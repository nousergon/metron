"""The command line of Metron, packaged as a wheel around its built Node.js parts."""

from importlib.metadata import PackageNotFoundError, version

try:
    __version__ = version("metron")
except PackageNotFoundError:
    __version__ = "0.0.0"
