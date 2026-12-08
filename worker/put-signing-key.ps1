# Sends the licence signing key to the worker without showing it.
Get-Content "$HOME\.couch-vendor\licence-signing-key.pem" -Raw | npx wrangler secret put SIGNING_KEY
