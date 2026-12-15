"""Stops Python 3.12 on Windows from asking WMI about the machine.

The first platform.system() or platform.machine() call in a process runs a
WMI query, and torch makes that call when it is imported. When the WMI service
answers slowly, Python 3.12.4 does not get an error back: the process dies
(exit 0xC000070A, shown in a terminal as -1073740022) with nothing printed.

This puts in place the stand-in Python itself uses where WMI is missing, so
platform reads the same facts from environment variables instead.

Loaded at every start of the environment it sits in by no_wmi_lookup.pth.
To undo, delete both files from that environment's site-packages.
"""
import platform


def _no_wmi(*keys):
    raise OSError("not supported")


platform._wmi_query = _no_wmi
