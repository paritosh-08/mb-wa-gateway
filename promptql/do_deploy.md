# Deploy on DigitalOcean

Part of the [gateway install](bot.md), after [Supabase](supabase.md) is ready. The bot does the deployment; the owner should not need a laptop or SSH session.

## What to provision

- **One always-on Droplet:** Start with Ubuntu 24.04 LTS, 1 shared vCPU, 1 GB RAM and 25 GB SSD. Add a 1 GB swap file that survives a reboot. Check the [current price](https://www.digitalocean.com/pricing/droplets). Memory use while WhatsApp sends the first chat history has not been measured, so watch it then.
- **Persistent link storage:** Mount a Docker volume at `/data`. The WhatsApp link is stored in `/data/wa-auth` and must survive container replacement. Deleting the Droplet deletes a local volume. For long-term use, offer encrypted off-host backups. Never start a second recorder to test a restore.
- **Restricted network access:** Follow the [firewall rules](#https-and-firewall) below. Allow outbound access to WhatsApp, Supabase, the image registry and the certificate provider.
- **More memory if needed:** If memory runs low, swap stays in use or the gateway is killed for lack of memory, move to 2 GB RAM with a CPU and RAM only resize. Agree the cost and a short pause in recording with the owner first, because the Droplet must be powered off. Do not resize the disk, because it cannot be made smaller again.
- **Monitoring:** Watch CPU, memory, swap and disk. `/health` shows that the gateway is running and can write to its link storage. Use the [status API](../docs/gateway-api.md#get-apiv1status) for the link and recording failures.

A block storage volume helps if the link must move to a replacement Droplet. A reserved IP helps if the address must survive replacement, but does not change the outbound IP by itself.

Do not add a load balancer, managed database or Spaces: Supabase holds the archive. Do not use App Platform, because its [temporary filesystem](https://docs.digitalocean.com/products/app-platform/details/limits/) would lose the WhatsApp link.

## Prepare the server

The DigitalOcean API cannot run commands inside a Droplet, so plan how the bot will reach it before creating it. Use a dedicated SSH key and verify the server's host key through a trusted channel. Apply the firewall from the start. If you use first-boot user data, keep secrets out of it. An `active` Droplet may still be setting up, so check that setup has finished.

Copy the runtime settings from the bot's VM to an environment file on the server, owned by root with mode `0600`. Do not send them through command arguments or print them.

## Run the gateway

The repository and image are public, so no GitHub or registry sign-in is needed. To find the image:

1. Look up the versions in the [repository tags](https://github.com/paritosh-08/mb-wa-gateway/tags). Choose the newest stable version. If there is none, use the newest prerelease and tell the owner.
2. Pull `ghcr.io/paritosh-08/mb-wa-gateway:<version>`. The image tag has no leading `v`: Git tag `v0.1.0` is image tag `0.1.0`. If the image is missing, check whether the [release build](https://github.com/paritosh-08/mb-wa-gateway/actions/workflows/release.yml) finished.
3. Check that the image's revision label matches the Git tag's commit, then record its digest.

Do not rely on the `latest` image tag. It exists only after a stable release and can change. Run the image by digest, with `GATEWAY_IMAGE` set to `ghcr.io/paritosh-08/mb-wa-gateway@sha256:<digest>`:

```sh
docker run -d --name mb-wa-gateway --init --restart unless-stopped \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
  --env-file /etc/mb-wa-gateway.env \
  --publish 127.0.0.1:3000:3000 \
  --mount type=volume,source=mb-wa-gateway-auth,target=/data \
  "${GATEWAY_IMAGE:?set the image by digest}"
```

The environment file needs `API_ACCESS_TOKEN`, `SUPABASE_URL` and `SUPABASE_SECRET_KEY`. Leave `RELAY_MCP_URL` and `RELAY_DATA_ENCRYPTION_KEY` unset unless the user asked for the relay. `LOG_LEVEL` is optional; see [Logs](../docs/gateway-api.md#logs). If you mount a host directory instead of a volume, follow the [ownership rules](../docs/gateway-api.md#running-the-api).

Never run two gateways against the same WhatsApp link, including during an upgrade.

## HTTPS and firewall

The gateway has no TLS of its own. Put a reverse proxy such as [Caddy](https://caddyserver.com/docs/) in front of it, and use the Droplet's IP address as the gateway's address. No domain name is needed: Let's Encrypt issues trusted certificates for IP addresses. A self-signed certificate is not enough.

- Use the short-lived certificate profile. It lasts about six days, so renewal must be reliable.
- Use a recent Caddy release. The version packaged with Ubuntu 24.04 is too old; 2.11.9 worked in testing.
- Set the IP as the default server name, because clients do not send one when connecting to an IP.
- Use the HTTP challenge on port 80 and turn off the TLS challenge, because port 443 is restricted.

| Port | Allow from |
| --- | --- |
| 22 | The bot's working environment |
| 80 | Anywhere, for issuing and renewing the certificate |
| 443 | PromptQL and the bot's working environment |
| 3000 | Nobody; keep it on loopback |

Find the outbound addresses for this project instead of copying them from another install. They can change, so check them first if a working connection starts to time out. Do not open port 443 to everyone to work around it.

Set up a regular check that alerts the owner privately if HTTPS fails or the certificate is close to expiry without being renewed. IP certificate issue has been tested; automatic renewal has not been observed yet.

## Verify before linking

- The running image has the recorded digest, and only one gateway uses this link storage.
- `/data` is a mounted volume, and `/health` returns `200`. A `503` means that the gateway cannot write to its link storage.
- Port 3000 is not reachable from outside.
- HTTPS works with certificate checks on from PromptQL and the bot's VM.
- The certificate check is active and its alert path has been tested.

Then [connect the gateway](gateway.md).

## Upgrade and roll back

Find the new version [the same way](#run-the-gateway). Compare it with the running version for schema or setting changes, and tell the owner that recording will pause briefly. Stop the old container before starting the new one with the same volume and settings. Keep the old container stopped, with automatic restart off, until the new one is stable. Confirm that the gateway reconnects without a new pairing code and records a new message.

If it fails, stop the new container before starting the old one. Roll back only if the old version works with the current schema and link state. If WhatsApp reports the link as revoked or replaced, investigate instead of rolling back. Do not revert migrations, delete saved state or open the firewall to recover.
