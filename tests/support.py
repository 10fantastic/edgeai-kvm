"""Board-local test configuration; use the same deployment settings as services."""
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'scripts'))
from ipkvm_runtime.settings import load, urls

SETTINGS = load()
HOST = SETTINGS['host']
PORT = SETTINGS['control_port']
URLS = urls(SETTINGS)
ORIGIN = URLS['control']
