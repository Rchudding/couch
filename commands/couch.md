---
description: Open a Couch room so friends can watch this project's session and suggest prompts
allowed-tools: Bash(couch host:*), Bash(couch join:*), Bash(couch --version)
---

Start or join a Couch room. Couch runs its own session in a local web app. It does not put guests
inside this terminal session.

If "$ARGUMENTS" looks like a join code (two words and a number, such as tiger-lamp-42):

1. Run `couch join $ARGUMENTS` in the background.
2. Tell the user their browser has opened and the host has to let them in.

Otherwise, host a room:

1. Run `couch host --continue` in the background, in the current project folder, so the room
   carries on from the latest session here. If the user asked for a fresh start, leave out
   `--continue`. If they asked for a trial run, use `couch host --demo`.
2. Read the first lines it prints and give the user the join code in one line, with the command
   friends run: `couch join <code>`.
3. Tell them the room is in their browser, and that they approve every guest, every guest prompt
   and every tool there.

If the `couch` command is not found, tell the user to install it from the Couch folder with
`npm install && npm run build && npm link`, then try again.

Never print the "Your screen" address in your reply: it holds a secret for the local app.
