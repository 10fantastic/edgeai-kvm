#!/usr/bin/env python3
"""Query deployment URLs or render MediaMTX's runtime configuration."""
import argparse
from pathlib import Path
from ipkvm_runtime.settings import load, urls, render_media


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command',choices=['control','player','media_api','rtsp','render-media'])
    args = parser.parse_args()
    settings = load()
    if args.command == 'render-media':
        directory = Path(settings['runtime_dir'])
        directory.mkdir(mode=0o700,parents=True,exist_ok=True)
        temporary = directory/'mediamtx.yml.tmp'
        temporary.write_text(render_media(settings))
        output = directory/'mediamtx.yml'
        temporary.replace(output)
        print(output)
    else:
        print(urls(settings)[args.command])


if __name__ == '__main__':
    main()
