# Unreleased — changes on `main` since 1.0.2

*Not a release.* Nothing on this page has a version number, a store upload or a
release date. It records what the code on `main` now does beyond the 1.0.2
build (prepared, not yet published), so the next release note starts from an accurate list. When a
release is cut, this content moves into that version's file and this page is
emptied. The in-extension *What's New* screen (`changelog.json`) is
deliberately not changed until then: it describes only what a shipped build
does.

Each statement below must be checked against the code on `main`, not against
commit messages. If the live catalog differs from the figures in
`changelog/released-catalog.json`, say so here with the new brand count.

## The website look

The browser extension and the Android app now use the same look as the
fitshield.net website.

### Browser extension

- **Every page has the website look**: the popup, Settings, the block page, the
  welcome wizard, What's New and Diagnostics. Panels have bold dark borders,
  hard offset shadows and 8 px rounded corners. Buttons are green with dark
  text, and sections are shown as coloured cards.
- **Dark mode keeps the same layout** with dark colors.
- **The light theme uses the website's colors.** If you kept the old default
  light theme, you get the new one automatically. Colors you picked yourself
  under **Theme** are not changed. FitShield does not rewrite your saved theme
  when it updates; the new light colors are drawn from its built-in preset.
- **The default Corner radius is 8 px.** It was 24 px in Settings and on the
  block page and 16 px in the popup. The **Corner radius** slider under **Theme**
  now starts at 8 instead of 12.
- **Your saved Corner radius and Popup width are kept** when you change colors
  or switch between light and dark. Only moving their sliders under **Theme**
  changes them.

### Android app

- **The app and the block screen use the same look** as the website.
- **Your saved Corner radius is kept** when you change colors or switch between
  light and dark. Only moving the **Corner radius** slider changes it.
- **Backups with the new light theme import as the light preset**, so they
  keep the theme's mode instead of becoming a custom theme.
- **The status bar and navigation bar follow the theme you chose in the app**,
  not only the phone's setting, so their icons stay readable against the app's
  colors.
