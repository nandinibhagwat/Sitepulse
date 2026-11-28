"""Run a SitePulse crawl from the command line."""

import asyncio
import os
import sys

from sitepulse import main


if __name__ == "__main__":
    if sys.platform == "win32":
        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nCrawl interrupted.")
