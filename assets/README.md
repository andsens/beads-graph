# assets/

- `DejaVuSans-ascii.ttf`: DejaVu Sans 2.37 (nixpkgs `dejavu_fonts_minimal`), subset to printable ASCII with
  `pyftsubset --unicodes=U+0020-007E --layout-features='' --no-hinting --name-IDs='*' --name-languages='*'`. The
  layout render (`src/render.rs`) embeds it for node IDs. Its licence (Bitstream Vera, DejaVu changes in the public
  domain) is in the font's own name table, kept whole by the subset.
