# To do

## Newsroom sign-in from newsroom-submit.ts

- **Keep the sign-in on Linux.** `newsroom-submit.ts` stores the refresh token
  only in the macOS keychain. On Linux and Windows it keeps the sign-in in
  memory, so every run asks for a browser sign-in. On Linux, add a store backend
  that runs `secret-tool` (libsecret), with the secret on stdin, never in an
  argument, behind the existing `PersistentStore`. Windows has no built-in
  command-line credential store without an npm dependency, so leave it on the
  memory store unless one is found.
