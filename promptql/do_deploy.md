# DigitalOcean deployment checklist

Run this phase from the [install bot](bot.md) after Supabase preflight and migrations pass. Use the current project's connected DigitalOcean integration against `https://api.digitalocean.com`. The bot provisions and configures the Droplet. No human laptop or SSH session is part of the normal flow.

## Provision the baseline

- [ ] **One always-on Basic Droplet.** Start with Ubuntu 24.04 LTS, 1 shared vCPU, 2 GiB RAM, and 50 GiB SSD. The [published price](https://www.digitalocean.com/pricing/droplets) for this size is $12/month before backups and Supabase. This is a starting size, not a measured capacity requirement. Watch CPU and memory during pairing, history import, and attachment processing before resizing.
- [ ] **Cloud Firewall and approved SSH keys.** Restrict SSH to approved sources. Never expose port 3000 directly. Bind it to loopback and put trusted HTTPS ingress in front of it. Use a private route where the PromptQL integration can reach it, or restricted HTTPS ingress. Allow outbound access to WhatsApp, Supabase and the image registry.
- [ ] **Persistent link storage.** Use a protected Docker volume mounted at `/data`; the gateway stores the link in `/data/wa-auth`. The volume survives container replacement and a Droplet reboot, not deletion of the Droplet. For a host directory, follow the [ownership and permission rules](../docs/gateway-api.md#running-the-api). Run only one gateway against the link. Before production, configure an encrypted off-host backup and test restoring it without starting a second live recorder.
- [ ] **Monitoring and alerts.** Enable [Droplet monitoring](https://docs.digitalocean.com/products/monitoring/) for CPU, RAM and disk. `/health` checks only process liveness. Use the authenticated [status API](../docs/gateway-api.md#get-apiv1status) for link state, failed writes, media failures and queue skips. Keep a record outside the process if historical counters are needed.

### Optional resources

- **Same-region Block Storage Volume:** Use one if you need to reattach the session disk to a replacement Droplet.
- **Reserved IPv4:** Use one if the inbound IP needs to survive Droplet replacement. A Reserved IP alone does not change the outbound source IP. If the outbound IP must stay fixed, [configure and verify outbound routing](https://docs.digitalocean.com/products/networking/reserved-ips/how-to/outbound-traffic/) separately.

Do not provision a load balancer, DigitalOcean Managed Database, or Spaces for this baseline; Supabase holds the archive and private attachments. Do not use App Platform: its [container filesystem is temporary and does not support volumes](https://docs.digitalocean.com/products/app-platform/details/limits/), so this image would lose its saved WhatsApp link when replaced.

## Provision and deploy

1. **Reconcile cloud resources.** Use the [DigitalOcean API](https://docs.digitalocean.com/reference/api/digitalocean/) to look up the agreed project, existing Droplets and firewalls, allowed region, available size/image and approved SSH key IDs. Identify this deployment by the agreed project/environment and stable resource name or tag. Reuse resources only when their ownership and settings match. After billable approval, use `POST /v2/droplets` for a new Droplet, record the returned ID, assign it to the approved project if needed, and poll `GET /v2/droplets/{id}` until active. Create or update the firewall within the approved policy and confirm it covers the Droplet. On an unclear result, reconcile by ID or exact project and tag; never create a second Droplet blindly.
2. **Configure the host through an approved automation path.** Use an approved host runner, or SSH from the install bot's VM with a scoped credential and a verified host key. Confirm the chosen route before provisioning. The DigitalOcean control API cannot execute commands inside the guest. If using [cloud-init](https://docs.digitalocean.com/products/droplets/how-to/provide-user-data/), use it only for non-secret bootstrap such as Docker setup; never put keys, tokens or passwords in user data. `active` is not proof that bootstrap finished. Check host access, bootstrap completion and Docker before deployment. If no approved access path exists, stop rather than broadening the firewall or leaving host-key checks disabled.
3. **Pull the approved image digest.** The registry is `ghcr.io/paritosh-08/mb-wa-gateway`. If private, authenticate the deployment runner with an approved read-only package credential. Do not change package visibility to make an install work. Verify the image is the intended release for this host; record the digest before starting. Do not use `latest` or let an unattended pull upgrade the gateway.
4. **Configure and start one recorder.** Deliver runtime secrets through the approved secret path into a root-owned `0600` environment file on the Droplet. Use `API_ACCESS_TOKEN` unique to this installation and the two Supabase runtime settings from [the previous phase](supabase.md). Keep `RELAY_MCP_URL` and `RELAY_DATA_ENCRYPTION_KEY` unset unless the relay has been separately approved. Do not put registry credentials in the runtime environment. Use the following Docker setup with the approved image digest exported as `GATEWAY_IMAGE`; use a dedicated container, file, and volume for this deployment. For upgrades, stop the prior container before starting its replacement, keeping the same volume.

   ```sh
   docker run -d --name mb-wa-gateway --init --restart unless-stopped \
     --env-file /etc/mb-wa-gateway.env \
     --publish 127.0.0.1:3000:3000 \
     --mount type=volume,source=mb-wa-gateway-auth,target=/data \
     "${GATEWAY_IMAGE:?set the approved registry image by digest}"
   ```

5. **Verify deployment before linking.** Check the volume is mounted to `/data` and writable by the container user; `/health` cannot prove this. Verify the container image digest, loopback-only binding, HTTPS certificate and approved ingress, and that another live recorder is not running for this link. Avoid dumping the container environment in diagnostics. Continue to [gateway integration and checks](gateway.md) only once the project's requests can reach that route.

For rollback, stop the broken container first. Preserve the authorized database and the protected auth volume. Restore the previously verified digest only if it is compatible with the installed schema and link state. Do not re-enable a revoked link or automatically revert migrations, wipe state, delete a Droplet or open firewall ports wider to recover.
