# DigitalOcean deployment checklist

Run this phase from the [install bot](bot.md) after Supabase preflight and migrations pass. Use the current project's [DigitalOcean connection](integrations.md) against `https://api.digitalocean.com`. If it is missing or not connected, prompt the user to set it up first. The bot provisions and configures the Droplet. No human laptop or SSH session is part of the normal flow.

## Provision the baseline

- [ ] **One always-on Basic Droplet.** Start with Ubuntu 24.04 LTS, 1 shared vCPU, 2 GiB RAM, and 50 GiB SSD. The [published price](https://www.digitalocean.com/pricing/droplets) for this size is $12/month before backups and Supabase. This is a starting size, not a measured capacity requirement. Watch CPU and memory during pairing, history import, and attachment processing before resizing.
- [ ] **Cloud Firewall and approved SSH keys.** Allow SSH only from the bot VM, HTTPS only from PromptQL and the bot VM, and port 80 from anywhere for certificates. [HTTPS](https.md#open-only-the-needed-ports) lists the rules and how to find the addresses. Never expose port 3000. Allow outbound access to WhatsApp, Supabase, Let's Encrypt, GitHub, Ubuntu packages and the image registry.
- [ ] **Trusted HTTPS.** Run Caddy on the Droplet in front of the gateway, using a hostname or the Droplet's IP address. Follow [HTTPS](https.md), including the daily certificate check.
- [ ] **Persistent link storage.** Use a protected Docker volume mounted at `/data`; the gateway stores the link in `/data/wa-auth`. The volume survives container replacement and a Droplet reboot, not deletion of the Droplet. For a host directory, follow the [ownership and permission rules](../docs/gateway-api.md#running-the-api). Run only one gateway against the link. Before production, configure an encrypted off-host backup and test restoring it without starting a second live recorder.
- [ ] **Monitoring and alerts.** Enable [Droplet monitoring](https://docs.digitalocean.com/products/monitoring/) for CPU, RAM and disk. `/health` checks only process liveness. Use the authenticated [status API](../docs/gateway-api.md#get-apiv1status) for link state, failed writes, media failures and queue skips. Keep a record outside the process if historical counters are needed.

### Optional resources

- **Same-region Block Storage Volume:** Use one if you need to reattach the session disk to a replacement Droplet.
- **Reserved IPv4:** Use one if the inbound IP needs to survive Droplet replacement. A Reserved IP alone does not change the outbound source IP. If the outbound IP must stay fixed, [configure and verify outbound routing](https://docs.digitalocean.com/products/networking/reserved-ips/how-to/outbound-traffic/) separately.

Do not provision a load balancer, DigitalOcean Managed Database, or Spaces for this baseline; Supabase holds the archive and private attachments. Do not use App Platform: its [container filesystem is temporary and does not support volumes](https://docs.digitalocean.com/products/app-platform/details/limits/), so this image would lose its saved WhatsApp link when replaced.

## Provision and deploy

1. **Reconcile cloud resources.** Use the [DigitalOcean API](https://docs.digitalocean.com/reference/api/digitalocean/) to look up the agreed project, existing Droplets and firewalls, allowed region, available size/image and approved SSH key IDs. Identify this deployment by the agreed project/environment and stable resource name or tag. Reuse resources only when their ownership and settings match. Create a tag and a firewall attached to that tag first, so the Droplet is covered as soon as it exists. After billable approval, use `POST /v2/droplets` for a new Droplet with that tag, monitoring on, the bot's SSH key and the [first-boot setup](#first-boot), record the returned ID, assign it to the approved project if needed, and poll `GET /v2/droplets/{id}` until active. Confirm that the firewall covers the Droplet. On an unclear result, reconcile by ID or exact project and tag; never create a second Droplet blindly.
2. **Connect to the host.** The DigitalOcean API cannot run commands inside the Droplet, so use SSH from the install bot's VM. Before provisioning, create a key pair for this install on the VM and register only the public key with DigitalOcean. After first boot, fetch `https://<ip>/hostkey.txt` with certificate checks on, save that key in a `known_hosts` file for this Droplet, and connect with `StrictHostKeyChecking=yes`. Do not accept an unknown host key. `active` does not mean that setup finished: wait for `/var/lib/gateway-bootstrap-done`, then check Docker and Caddy. If no approved access path exists, stop rather than broadening the firewall or leaving host-key checks disabled.
3. **Pull the approved image digest.** The registry is `ghcr.io/paritosh-08/mb-wa-gateway`. If private, authenticate the deployment runner with an approved read-only package credential. Do not change package visibility to make an install work. Verify the image is the intended release for this host; record the digest before starting. Do not use `latest` or let an unattended pull upgrade the gateway.
4. **Configure and start one recorder.** From the VM script in [the previous phase](supabase.md), send the runtime settings over SSH standard input into `/etc/mb-wa-gateway.env`, owned by root with mode `0600`. Write to a temporary file with those permissions, then rename it. It holds `API_ACCESS_TOKEN`, `SUPABASE_URL` and the gateway's `SUPABASE_SECRET_KEY`. Put the app's own Supabase key in a separate file with the same permissions, such as `/etc/mb-wa-gateway-app.env`; do not pass that file to the container. Keep `RELAY_MCP_URL` and `RELAY_DATA_ENCRYPTION_KEY` unset unless the relay has been separately approved. Do not put registry credentials in the runtime environment. Use the following Docker setup with the approved image digest exported as `GATEWAY_IMAGE`; use a dedicated container, file, and volume for this deployment.

   ```sh
   docker run -d --name mb-wa-gateway --init --restart unless-stopped \
     --env-file /etc/mb-wa-gateway.env \
     --publish 127.0.0.1:3000:3000 \
     --mount type=volume,source=mb-wa-gateway-auth,target=/data \
     "${GATEWAY_IMAGE:?set the approved registry image by digest}"
   ```

5. **Turn on HTTPS.** Replace the first-boot Caddy configuration, check the result and schedule the certificate check, following [HTTPS](https.md).
6. **Verify deployment before linking.** Check the volume is mounted to `/data` and writable by the container user; `/health` cannot prove this. Verify the container image digest, loopback-only binding, HTTPS certificate and approved ingress, and that another live recorder is not running for this link. Avoid dumping the container environment in diagnostics. Continue to [gateway integration and checks](gateway.md) only once the project's requests can reach that route.

## First boot

Pass this as [user data](https://docs.digitalocean.com/products/droplets/how-to/provide-user-data/) when creating the Droplet. It contains no secrets, and must stay that way: anyone with access to the Droplet's metadata can read it. It installs Docker and Caddy, gets a certificate for the Droplet's IP, and publishes the SSH host's public key over HTTPS so the bot can verify the host before its first login. A deployment that will use a hostname can start this way too, because the IP is not known in advance.

```yaml
#cloud-config
package_update: true
packages:
  - docker.io
  - curl
ssh_pwauth: false
runcmd:
  - |
    set -eu
    V=2.11.9
    IP=$(curl -fsS http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address)
    cd "$(mktemp -d)"
    B=https://github.com/caddyserver/caddy/releases/download/v$V
    curl -fsSLO "$B/caddy_${V}_linux_amd64.deb"
    curl -fsSLO "$B/caddy_${V}_checksums.txt"
    grep " caddy_${V}_linux_amd64.deb\$" "caddy_${V}_checksums.txt" | sha512sum -c -
    DEBIAN_FRONTEND=noninteractive dpkg -i "caddy_${V}_linux_amd64.deb"
    apt-mark hold caddy
    mkdir -p /var/www/bootstrap
    install -m 644 /etc/ssh/ssh_host_ed25519_key.pub /var/www/bootstrap/hostkey.txt
    cat > /etc/caddy/Caddyfile <<EOF
    {
      default_sni $IP
    }
    https://$IP {
      tls {
        issuer acme {
          profile shortlived
          disable_tlsalpn_challenge
        }
      }
      root * /var/www/bootstrap
      file_server
    }
    EOF
    systemctl enable --now docker
    systemctl enable caddy
    systemctl restart caddy
    touch /var/lib/gateway-bootstrap-done
```

This is for an AMD64 Droplet. If the HTTPS page does not appear within a few minutes, check that port 80 is open to the internet and that the VM's IP is allowed on port 443. If the bot still cannot get in, ask the owner to read `/var/log/cloud-init-output.log` from the DigitalOcean console.

## Upgrade

1. Read the release notes for schema or configuration changes, and get approval for a short recording gap. Check that the gateway is `connected`.
2. Pull the new image by version. Image tags have no leading `v`: Git tag `v0.2.0` is image `0.2.0`. Check that its `org.opencontainers.image.revision` label matches the reviewed commit, then use its digest.
3. Stop the running container, set its restart policy to `no`, and rename it so it is kept for rollback. Start the new one with the same environment file, port and volume. Never run both: they share one WhatsApp link.
4. Wait for `connected` without a new pairing code. Check the volume, restart count, safe logs and one new message.
5. If it does not connect, stop. A `revoked` or `replaced` link needs review, not a rollback. Otherwise use the rollback steps below. Remove the old container only after the new one has been stable for an agreed time.

## Roll back

Stop the broken container first. Preserve the authorized database and the protected auth volume. Restore the previously verified digest only if it is compatible with the installed schema and link state. Do not re-enable a revoked link or automatically revert migrations, wipe state, delete a Droplet or open firewall ports wider to recover.
