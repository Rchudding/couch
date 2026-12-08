# Key delivery

A small Cloudflare Worker. After someone pays, Stripe sends them to this worker, which checks the
payment with Stripe and shows them their licence key on the spot. Nothing is stored: the same
payment always gets the same key, so a buyer who loses theirs can open the same address again.

## Put it live

Run these from the `worker` folder. The first two secrets are pasted by you and never saved here.

1. Sign in to Cloudflare.

       npx wrangler login

2. In Stripe, make a restricted key: Developers, API keys, Create restricted key. Give it **Read**
   on **Checkout Sessions** and nothing else. Then paste it when this asks:

       npx wrangler secret put STRIPE_KEY

3. Add the licence signing key. This sends the file straight in without showing it.

   PowerShell:

       Get-Content $HOME\.couch-vendor\licence-signing-key.pem -Raw | npx wrangler secret put SIGNING_KEY

4. Deploy. It prints the worker's address, such as `https://couch-keys.<you>.workers.dev`.

       npx wrangler deploy

5. In Stripe, edit each payment link. Under **After payment**, choose **Don't show confirmation
   page** and set the address to:

       https://couch-keys.<you>.workers.dev/thanks?session_id={CHECKOUT_SESSION_ID}

   Type `{CHECKOUT_SESSION_ID}` exactly as written. Stripe swaps in the real id.

## Check it

Buy a licence with a real card, or in Stripe's test mode with a test key in step 2. You should land
on a page with a key. Run `couch activate <key>` and then `couch licence`.

## What it will not do

- It does not email the key. The buyer sees it on the page and can come back to the same address.
- It does not take a key back after a refund. Keys are checked offline, so they cannot be switched
  off one by one.
