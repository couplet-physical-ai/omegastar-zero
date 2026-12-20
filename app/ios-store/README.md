# App Store listing

Text and answers to start from when you list your own build of the iPhone app. The project does not publish the app; [docs/mobile/ios.md](../../docs/mobile/ios.md) shows how to build and upload it with your own Apple developer account.

| File | App Store Connect field | Limit |
|------|-------------------------|-------|
| `metadata/en-US/name.txt` | Name | 30 characters; must be unique on the App Store, so add your team's name if it is taken |
| `metadata/en-US/subtitle.txt` | Subtitle | 30 characters |
| `metadata/en-US/promotional_text.txt` | Promotional Text | 170 characters |
| `metadata/en-US/description.txt` | Description | 4000 characters |
| `metadata/en-US/keywords.txt` | Keywords | 100 characters, comma separated |
| `metadata/en-US/support_url.txt` | Support URL | replace the placeholder |
| `metadata/en-US/marketing_url.txt` | Marketing URL | optional; replace the placeholder |
| `metadata/en-US/privacy_url.txt` | Privacy Policy URL | required; replace the placeholder |
| `metadata/en-US/release_notes.txt` | What's New in This Version | 4000 characters |
| `metadata/primary_category.txt`, `metadata/secondary_category.txt` | Category | |
| `metadata/copyright.txt` | Copyright | |
| `app-privacy.md` | App Privacy | |
| `review-notes.md` | App Review Information | |
| PNGs from `scripts/ios/screenshots.sh` on an iPhone 17 Pro Max simulator | iPhone 6.9" Display screenshots | 1320 × 2868, up to 10 |

Age rating: answer *None* to every content question, since the app has no unrestricted web access, no gambling and no public user-generated content (chat stays within your team). The rating comes out as 4+.
