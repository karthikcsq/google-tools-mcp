# Root review of quality checkpoint

Apply when resuming quality after PR171 corrections. This is not a completion report.

1. **Native PowerShell timer pipeline does not keep the server's stdin open.** Root reproduced with PowerShell 5.1.26100.9168: `node -e "console.error('producer-start:' + Date.now()); setTimeout(() => {}, 1000)" | node -e "console.error('consumer-start:' + Date.now()); process.stdin.resume(); process.stdin.on('end', () => console.error('consumer-eof:' + Date.now()));"`. Producer started at1788825184771, consumer only at1788825186693, EOF1788825186742. The documented 40second producer will therefore finish before the server launches. Use a cross-platform Node spawn helper with open stdin and a bounded authenticated discover/tools-list probe, or equivalent actual protocol verification. Do not replace it with immediate EOF. Verify actual native PS5.1 and Bash recipes.

2. **Stable build metadata may contain a hyphen.** The publish check `[[ "$version" == *-* ]]` classifies `4.0.0+build-tag` as a prerelease even though the new SemVer parser accepts it as stable. Either explicitly reject build metadata for npm publication (with stated policy and tests) or derive the prerelease field correctly. Use shared dependency-free parsed-version classification and behavioral cases, not an assertion that a particular Bash string exists.

3. **Current qualityReleasePlumbing tests mostly copy implementation strings.** Replace these mirrored assertions with meaningful behavioral tests: staged-only formatting in a disposable Git repo with unstaged changes preserved; consumer install/prepare without Git/devDependencies; prepush failure propagation; real SemVer distribution-tag classification. Actual GitHub matrix success verifies CI. Do not retain a test solely to demand an exact SHA/script string.

4. **Do not drop published-registry verification.** RELEASING currently replaces the after-publication install check with a before-publication local pack recipe. Both are useful: validate candidate pack before tagging, then install the exact published version in independent scratch after registry propagation and check actual version/protocol. Correct the obsolete 'There is no --help flag' text when diagnostics is integrated. Do not claim a local tarball proves the registry artifact.

5. Add formatter ignores/scoped format command so `.planning`, nested worktrees, generated inventories, runtime outputs and other ignored artifacts are not swept by `prettier --write .`. Keep staged-only precommit, no repository formatting sweep. Add CI cancellation/concurrency for superseded PR heads to avoid duplicate six-way matrices.

Root found the inline prepare bootstrap sensible for `files:[dist]` consumer safety, and the precise string-based SemVer numeric comparison avoids integer precision loss. Remaining checks include actual hook execution/production pack install, inventory refresh, full suite and cross-platform CI.
