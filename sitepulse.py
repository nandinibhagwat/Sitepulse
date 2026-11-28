import asyncio
import argparse
import sys
import time
import os
import contextlib
from crawler.engine import CrawlerEngine # Assuming your crawler class is in engine.py
from report import generate_report

async def main():
    # Set up command line argument parsing
    parser = argparse.ArgumentParser(description="SitePulse: SEO & PPC Diagnostic Crawler")
    parser.add_argument("url", help="The starting URL to crawl (e.g., https://example.com)")
    parser.add_argument("--pages", type=int, default=50, help="Maximum number of pages to crawl (default: 50)")
    parser.add_argument("--depth", type=int, default=3, help="Maximum crawl depth (default: 3)")
    parser.add_argument("--results-file", help=argparse.SUPPRESS)
    
    args = parser.parse_args()
    
    # Configure database access through environment variables.
    db_host = os.getenv("SITEPULSE_DB_HOST", "localhost")
    db_user = os.getenv("SITEPULSE_DB_USER", "root")
    db_pass = os.getenv("SITEPULSE_DB_PASSWORD", "")
    db_name = os.getenv("SITEPULSE_DB_NAME", "sitepulse_db")
    if not db_pass and not args.results_file:
        parser.error("Set SITEPULSE_DB_PASSWORD before starting a crawl.")
    if args.pages < 1 or args.depth < 0:
        parser.error("--pages must be positive and --depth cannot be negative.")

    log_stream = sys.stderr if args.results_file == "-" else sys.stdout
    print("\n" + "="*50, file=log_stream)
    print(f"🚀 INITIALIZING SITEPULSE FOR: {args.url}", file=log_stream)
    print("="*50 + "\n", file=log_stream)

    start_time = time.time()

    # Step 1: Initialize and run the crawler
    crawler = CrawlerEngine(
        start_url=args.url,
        db_host=db_host,
        db_user=db_user,
        db_password=db_pass,
        db_name=db_name,
        max_pages=args.pages,
        max_depth=args.depth,
        results_file=args.results_file,
    )
    
    print("[*] Starting diagnostic crawl...", file=log_stream)
    if args.results_file == "-":
        with contextlib.redirect_stdout(sys.stderr):
            await crawler.run()
    else:
        await crawler.run()
    
    # Step 2: Generate the report
    if not args.results_file:
        print("\n[*] Compiling diagnostic data...", file=log_stream)
        await generate_report()
    
    elapsed_time = round(time.time() - start_time, 2)
    print(f"\n[+] Total Execution Time: {elapsed_time} seconds.", file=log_stream)
    print("="*50 + "\n", file=log_stream)

if __name__ == "__main__":
    # Windows loop policy fix
    if sys.platform == 'win32':
        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
        
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n[-] Process interrupted by user. Exiting...")
