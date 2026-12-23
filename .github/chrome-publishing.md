# Publishing Lectio Sync for Chrome

The version in `manifests/manifest.chrome.json` is the release decision. Increase it in a reviewed change when Chrome users should receive an update. CI ships it unchanged. For example, 0.4.4 and 0.4.5.0 both skip upload when 0.4.5 is live. Version 0.4.5.1 is eligible. A new CI run does not create a new version.

## Activation

1. Set the repository variables `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_BRAVE_OAUTH_CLIENT_ID` to the distinct public clients shipped in the extension. Set `CWS_PUBLISHER_ID`, `CWS_SERVICE_ACCOUNT` and `CWS_PROVIDER` to the publisher, linked service account and full Workload Identity Federation provider resource name.
2. Restrict the Google provider to the numeric repository and owner IDs, refs/heads/main, .github/workflows/ci.yml on main and the permitted events. Allow workflow_dispatch for manual releases. Require review of workflow, manifest and release script changes. The linked account has publisher-wide access.
3. Use Actions → CI → Run workflow on main. This is a real submission to the [public listing](https://chromewebstore.google.com/detail/lectio-sync/nfohialalajdfcdgfafknbeagcdojmpn) if the version is newer. Google publishes on approval.
4. For automatic releases, allow push and schedule in the provider condition as well, then set `CWS_AUTO_PUBLISH=true`. Leave it unset for manual releases only. Removing CWS_PROVIDER disables all submissions.

Pull requests test packaging with dummy clients. The release build runs without OIDC access. Only the submission job can request a token. It checks the ZIP digest, version and both clients and verifies main is still current before upload.

## Recovery

Pending reviews and staged releases are left untouched. Resolve staged releases in the dashboard. Automatic mode checks again on main pushes and every six hours. Manual dispatch is the fallback if schedules are disabled. A deferred version uses the latest verified main at submission time, including intervening changes. Once submitted, further fixes require another version bump.

Validation warnings block submission. If upload is asynchronous, Google may omit the version and only provide item-wide status. CI stops before publication in that case. Inspect the draft in the Developer Dashboard before submitting it manually or preparing a higher version. Do the same after an ambiguous error or a failed publish following upload. For rejected or cancelled versions, correct the issue and bump the manifest.
