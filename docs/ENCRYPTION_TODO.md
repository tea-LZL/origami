# Encryption / privacy TODO

Origami is an IMAP/POP3 + SMTP client, not a zero-access encrypted mail service. Track the
remaining Proton-encryption assumptions and product copy here.

## Already addressed

- [x] Removed false “Stored with zero-access encryption” lock/claim from plaintext received and
  sent messages.
- [x] Hid unsupported composer controls: External encryption/password-protected mail,
  self-destruct expiration, Attach public key, Request read receipt.
- [x] Disabled the corresponding keyboard shortcuts.
- [x] Replaced encrypted-search onboarding with the local Rust FTS content index.
- [x] Renamed message headers download from `pgp.txt` to `message.txt`.

## TODO

- [ ] Incoming PGP encrypted/signed mail: no local key management, decryption, or signature
  verification. Decide whether to implement local PGP or show an explicit “PGP not supported”
  state instead of Proton decryption UI.
- [ ] Outgoing PGP/encryption: plain SMTP cannot provide Proton E2EE. Remove or fully isolate the
  remaining send-preference/key-lookup pipeline and any latent PGP compose paths.
- [ ] Local data at rest: decide whether to encrypt local SQLite/cache/attachments or at least
  move IMAP/SMTP passwords to the OS keyring; make the privacy position explicit in the UI.
- [ ] Key Transparency / sender verification / key pinning / Trust public key modals: ensure
  none can surface or link to the nonexistent `/encryption-keys` settings route.
- [ ] Disable or rewrite latent Proton encryption surfaces when flags/onboarding allow them:
  post-quantum spotlight, onboarding “Advanced encryption”, encrypted Drive save prompts,
  calendar-invite encryption banners, encrypted cloud-storage tips.
- [ ] Attachment signature verification UI: ensure attachments are never labelled verified; if a
  status is surfaced, label it as not PGP-verified.
- [ ] Add explicit product copy explaining Origami’s local/IMAP security model and no E2EE.
