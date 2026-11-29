# Webhooks

Webhooks send an HTTP POST to your server when something happens in Nimbus, such as a task being created or completed.

## Creating a webhook

Admins open **Settings > Integrations > Webhooks > Add endpoint**, enter an HTTPS URL and choose the events to receive. Plain HTTP endpoints and private network addresses are not allowed.

## Verifying signatures

Every delivery has an `X-Nimbus-Signature` header: an HMAC-SHA256 of the timestamp and the raw request body, keyed with your endpoint's signing secret. Recompute it on your server and compare in constant time. Reject requests whose `X-Nimbus-Timestamp` is more than 5 minutes old to prevent replay.

## Retries

Your endpoint must answer with a 2xx status within 10 seconds. Failed deliveries are retried with exponential backoff for up to 24 hours (8 attempts). After 50 consecutive failures the endpoint is disabled and the admins get an email.

## Testing

Use **Send test event** on the endpoint page to deliver a sample payload. The delivery log shows the status code and response time of the last 100 deliveries.
