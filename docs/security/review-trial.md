# Security review of the trial address

> Last updated: 2026-12-28 — P23.14
> Source: review of commit 4fadb3b0 before the address is opened for the first time; two reviewers (sign-in, exposure), each finding checked by a second reader · Owner of: the result of that review

**Scope.** `infra/compose/trial/` (P23.04): the passphrase service, the sign-in of the API with it, the closed registration, the composed
stack, the proxy, `trial.sh` and what it does with Tailscale Serve. The use: one owner, their real mailbox, a shared development
machine, a private network with the owner's devices only.

**Result.** No blocker, no major finding. Five minor ones, all fixed in P23.14:

| # | Finding | Fix |
|---|---|---|
| 1 | A passphrase typed with a space at an end was stored without it, so the page never accepted it | It is kept as typed |
| 2 | On the ports 443, 8443 and 10000 another project of the machine could later open the trial to the internet with Funnel, which works per port | These ports are refused |
| 3 | The containers read two files from the checkout, so a merge changed the running trial at its next restart | `up` copies the files; a running trial keeps its version |
| 4 | A full disk during `up` emptied the settings, and the next message named only `down --purge` | Written beside the old file and moved; the message says how to keep the data |
| 5 | Where Docker starts only on first use, the trial is away after a reboot, and nothing said so | `up` and the guide say it |

**Checked without a finding.** Passphrase check (scrypt, constant time, counted before the hash), codes (256 bits, 120 s, once), nonce,
PKCE, exact redirect addresses, forms from other sites, framing; every path that can create a user; refresh and sign-out; one
published port on loopback; no trust in forwarded addresses; private, tailnet and link-local targets refused for outgoing connections;
secrets outside Git and the build context; logs without mail or credentials.

**Accepted.** A device of the private network can use up the attempts and so keep new sign-ins waiting. Processes of the same user, and
whoever may use Docker, can read the secrets. There is no backup.

**NOT RUN.** A real `up`, Tailscale Serve, a second device, a reboot: they belong to the hand-over to the owner.
