"""Run only the local probes, with no network sockets (Linux, libseccomp)."""
import ctypes as c
import errno
import os
import sys

lib = c.CDLL("libseccomp.so.2")
lib.seccomp_init.restype = c.c_void_p
ctx = c.c_void_p(lib.seccomp_init(0x7fff0000))  # SCMP_ACT_ALLOW
if not ctx:
    raise RuntimeError("seccomp_init failed")
for name in (b"socket", b"connect", b"io_uring_setup"):
    nr = lib.seccomp_syscall_resolve_name(name)
    if nr < 0 or lib.seccomp_rule_add(ctx, 0x50000 | errno.EPERM, nr, 0):
        raise RuntimeError(name)
if lib.seccomp_load(ctx):
    raise RuntimeError("seccomp_load failed")
os.execvpe(sys.argv[1], sys.argv[1:], {"PATH": os.environ["PATH"], "HOME": os.environ["HOME"]})
