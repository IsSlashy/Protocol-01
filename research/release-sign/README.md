# Release signing for Styx deliveries

One manifest of SHA-512 digests, signed twice: Ed25519, and SLH-DSA-SHA2-256s (FIPS 205, hash-based, stateless).
A delivery is accepted only when both signatures verify and every file matches the manifest.

    STYX_RELEASE_PASSPHRASE=... node cli.mjs keygen <out-dir>
    STYX_RELEASE_PASSPHRASE=... node cli.mjs sign <release-key.sealed.json> <label> <file...>
    node cli.mjs verify <release-keys.pub.json> <dir>

`keygen` writes the secret keys sealed with scrypt and AES-256-GCM, and the public keys beside them. It never overwrites.
`sign` writes `MANIFEST.json` and `MANIFEST.sig.json` next to the first file. `verify` exits 1 and prints each reason on refusal.

Smoke run on 4 Dec 2026 (Node, @noble/post-quantum 0.6.1, @noble/curves 2.2.0): two files signed in about 3 seconds;
the signature file is 60,050 bytes; a changed file, a changed manifest and a wrong passphrase were each refused.

Not done here: an automated test file, a published copy of the public keys, and a second implementation to check
the SLH-DSA signatures against. The release key must be generated and kept on a machine trusted for that purpose.
