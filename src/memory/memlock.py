#!/usr/bin/env python3
"""hsync memory lock helper (SPEC 5.4). Python 3.9+, stdlib only.

Takes the same lock Hermes takes (hermes-agent tools/memory_tool_store.py, MemoryStore._file_lock):
fcntl.flock(LOCK_EX) on the separate file <target>.lock, opened O_RDWR|O_CREAT|O_NOFOLLOW, 0600.
One session covers read, merge (done by the caller) and rename, so no Hermes write can slip in between.

Usage: memlock.py <target> <lock_timeout_s> <command_timeout_s>

Protocol (stdout is binary):
  -> {"ok": true, "exists": bool, "size": n, "sha256": hex|"absent"}\n  followed by n raw bytes
  <- "commit <tmpfile> <expected_sha256>\n" or "abort\n" on stdin
  -> {"ok": true, "result": "committed"|"aborted"}\n
Errors are a single JSON line {"ok": false, "error": ...}. Exit codes: 0 ok, 2 usage or bad command,
3 lock timeout, 4 sha mismatch, 5 command timeout, 6 io error. The lock is released on exit.
Never logs or echoes file contents.
"""
import errno
import fcntl
import hashlib
import json
import os
import select
import stat
import sys
import time

TMP_PREFIX = ".hsync_"


def emit(obj):
    sys.stdout.buffer.write((json.dumps(obj, sort_keys=True) + "\n").encode("utf-8"))
    sys.stdout.buffer.flush()


def read_target(target):
    """Bytes of target, or None if absent. Refuses symlinks and non-regular files."""
    try:
        fd = os.open(target, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    except OSError as e:
        if e.errno == errno.ENOENT:
            return None
        raise
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, "not a regular file")
        chunks = []
        while True:
            b = os.read(fd, 65536)
            if not b:
                break
            chunks.append(b)
        return b"".join(chunks)
    finally:
        os.close(fd)


def sha_of(data):
    return "absent" if data is None else hashlib.sha256(data).hexdigest()


def read_command(timeout):
    """One line from stdin within timeout seconds, or None on timeout/EOF."""
    deadline = time.monotonic() + timeout
    buf = b""
    while b"\n" not in buf:
        left = deadline - time.monotonic()
        if left <= 0:
            return None
        ready, _, _ = select.select([0], [], [], left)
        if not ready:
            return None
        chunk = os.read(0, 4096)
        if not chunk:
            return None
        buf += chunk
        if len(buf) > 8192:
            return None
    return buf.split(b"\n", 1)[0].decode("utf-8", "replace")


def acquire(fd, timeout):
    deadline = time.monotonic() + timeout
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except OSError as e:
            if e.errno not in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EACCES):
                raise
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.05)


def fsync_dir(d):
    try:
        fd = os.open(d, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def main(argv):
    if len(argv) != 4:
        emit({"ok": False, "error": "usage"})
        return 2
    target = os.path.abspath(argv[1])
    try:
        lock_timeout = float(argv[2])
        cmd_timeout = float(argv[3])
    except ValueError:
        emit({"ok": False, "error": "usage"})
        return 2
    target_dir = os.path.dirname(target)

    try:
        fd = os.open(target + ".lock", os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
    except OSError as e:
        emit({"ok": False, "error": "lock-open", "errno": e.errno})
        return 6
    try:
        try:
            os.fchmod(fd, 0o600)
            if not acquire(fd, lock_timeout):
                emit({"ok": False, "error": "lock-timeout"})
                return 3
            data = read_target(target)
        except OSError as e:
            emit({"ok": False, "error": "io", "errno": e.errno})
            return 6
        sha = sha_of(data)
        emit({"ok": True, "exists": data is not None, "size": len(data or b""), "sha256": sha})
        if data:
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()

        line = read_command(cmd_timeout)
        if line is None:
            emit({"ok": False, "error": "command-timeout"})
            return 5
        if line == "abort":
            emit({"ok": True, "result": "aborted"})
            return 0
        # "commit <tmpfile> <sha>": the tmpfile path may contain spaces, the sha never does.
        rest = line[len("commit "):] if line.startswith("commit ") else ""
        tmp, _, expected = rest.rpartition(" ")
        if not tmp or not expected:
            emit({"ok": False, "error": "bad-command"})
            return 2

        tmp = os.path.abspath(tmp)
        if os.path.dirname(tmp) != target_dir or not os.path.basename(tmp).startswith(TMP_PREFIX):
            emit({"ok": False, "error": "bad-tmpfile"})
            return 2
        try:
            st = os.lstat(tmp)
            if not stat.S_ISREG(st.st_mode):
                emit({"ok": False, "error": "bad-tmpfile"})
                return 2
            current = sha_of(read_target(target))
            if expected != sha or current != sha:
                os.unlink(tmp)
                emit({"ok": False, "error": "sha-mismatch"})
                return 4
            os.chmod(tmp, 0o600)
            os.replace(tmp, target)
            fsync_dir(target_dir)
        except OSError as e:
            emit({"ok": False, "error": "io", "errno": e.errno})
            return 6
        emit({"ok": True, "result": "committed"})
        return 0
    finally:
        os.close(fd)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
