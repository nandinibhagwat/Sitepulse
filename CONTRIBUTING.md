# Contributing

Bug reports and fixes are welcome. For a larger change, please open an issue first so we can agree on the approach.

1. Set the project up as described in the [README](README.md#run-it).
2. Make the change on a branch, with a test that fails without it.
3. Run the checks for the parts you touched:

   | Part | Commands |
   | --- | --- |
   | Crawler | `pip install -r requirements-dev.txt`, then `pytest` |
   | API and worker | `npm test` in `backend`, with `DATABASE_URL` and `REDIS_URL` set to include the integration tests |
   | Dashboard | `npm run lint` and `npm run build` in `frontend` |

4. Open a pull request that says what was wrong and how you checked the fix.

To add an SEO check, write it in `crawler/seo.py`, give it a label and weight in `backend/report.js`, and add it to the table in the README. Test the crawler only on sites you are allowed to scan.
