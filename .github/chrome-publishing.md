# Publishing Lectio Sync for Chrome

The CI workflow tests pull requests. After a push to main passes verification, the publish job packages the Chrome extension and submits it to the existing public [Lectio Sync listing](https://chromewebstore.google.com/detail/lectio-sync/nfohialalajdfcdgfafknbeagcdojmpn). Google reviews the submission and publishes it on approval. Chrome then delivers the update on its own schedule.

The generated manifest adds the CI run number to the three-part Chrome version. For example, run 40 of version 0.4.4 produces 0.4.4.40. Keep the three-part version nondecreasing. Before the run number exceeds 65535, replace this numbering scheme. The repository manifest and other browser packages stay unchanged.

## Configuration

GitHub Actions uses five repository variables. GOOGLE_OAUTH_CLIENT_ID and GOOGLE_BRAVE_OAUTH_CLIENT_ID are the public clients shipped in the extension. CWS_PUBLISHER_ID, CWS_SERVICE_ACCOUNT and CWS_PROVIDER identify the publisher, the linked service account and its full Workload Identity Federation provider resource name. Removing CWS_PROVIDER pauses submissions. No service account key is needed.

The Google provider must restrict access to this repository and owner by numeric ID, refs/heads/main, the CI workflow path, and push or workflow_dispatch events. Keep changes to the CI workflow and release scripts under review. Chrome Web Store grants the linked account access across the publisher.

## Recovery

If a previous version is pending review or staged, the workflow stops without cancelling it. Once it clears, open Actions → CI → Run workflow on main to submit the latest code. Use a fresh run after a rejected submission or a failed publish following a successful upload. A fresh run creates a new version. Check the Developer Dashboard before retrying an ambiguous API error. A pending review is not a live release.
