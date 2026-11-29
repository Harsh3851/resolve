# API rate limits

The Nimbus REST API limits how many requests a client can make so that one integration cannot slow down everyone else.

## Limits per plan

- Team: 100 requests per minute per API token.
- Business: 600 requests per minute per API token.
- Enterprise: 1,200 requests per minute per API token, higher on request.

Every workspace additionally has a ceiling of 3,000 requests per minute across all its tokens.

## Rate limit headers

Each response includes `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` (seconds until the window resets).

## When you hit the limit

The API answers **HTTP 429 Too Many Requests** with a `Retry-After` header that says how many seconds to wait. Retrying immediately does not help and keeps you limited. Use exponential backoff with jitter, and cache responses you read often.

## Bulk operations

To create or update many records, use the batch endpoints (up to 100 items per request) instead of one request per item. Exports of large datasets should use the asynchronous export API.
