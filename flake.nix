{
  description = "Interactive view of a beads issue graph";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      # Unfree because it links beads_rust (see meta.license); allowed here for this package alone
      forAll =
        f:
        nixpkgs.lib.genAttrs systems (
          system:
          f (
            import nixpkgs {
              inherit system;
              config.allowUnfreePredicate = pkg: nixpkgs.lib.getName pkg == "beads-graph";
            }
          )
        );
      # beads_rust's build dependencies (vergen) need rustc >= 1.96, and fsqlite-pager uses
      # #![feature(core_intrinsics)] on x86_64, which upstream builds with a pinned nightly
      env = {
        RUSTC_BOOTSTRAP = "1";
        OPENSSL_NO_VENDOR = "1";
      };
    in
    {
      packages = forAll (pkgs: {
        default = self.packages.${pkgs.stdenv.hostPlatform.system}.beads-graph;
        # The view's static files (web/dist), which the binary embeds
        view = pkgs.buildNpmPackage {
          pname = "beads-graph-view";
          version = (nixpkgs.lib.importTOML ./Cargo.toml).package.version;
          src = nixpkgs.lib.fileset.toSource {
            root = ./web;
            fileset = nixpkgs.lib.fileset.unions [
              ./web/package.json
              ./web/package-lock.json
              ./web/build.mjs
              ./web/tsconfig.json
              ./web/src
              ./web/static
            ];
          };
          npmDepsHash = "sha256-a9+RbYD1udkQRhcx4z+w0LkNgitzQR14XyzAnddnfLc=";
          installPhase = ''
            runHook preInstall
            cp -r dist $out
            runHook postInstall
          '';
        };
        # The Paseo plugin as a directory to register (agent-sandbox's Paseo module: plugins): the files of
        # paseo/package.json. Its imports are all the host's, so it needs no node_modules
        paseo-plugin = pkgs.runCommand "beads-graph-paseo-plugin" { } ''
          cp -r ${
            nixpkgs.lib.fileset.toSource {
              root = ./paseo;
              fileset = nixpkgs.lib.fileset.unions [
                ./paseo/paseo-plugin.json
                ./paseo/OVERVIEW.md
                ./paseo/index.client.tsx
                ./paseo/index.server.ts
                ./paseo/client
                ./paseo/server
                ./paseo/shared
              ];
            }
          } $out
          chmod -R u+w $out
          # The packaged plugin starts its own binary unless the Binary setting names another
          echo 'export const DEFAULT_BINARY = "${
            self.packages.${pkgs.stdenv.hostPlatform.system}.beads-graph
          }/bin/beads-graph";' > $out/server/default-binary.ts
        '';
        beads-graph = pkgs.rustPlatform.buildRustPackage {
          pname = "beads-graph";
          version = (nixpkgs.lib.importTOML ./Cargo.toml).package.version;
          src = nixpkgs.lib.fileset.toSource {
            root = ./.;
            fileset = nixpkgs.lib.fileset.unions [
              ./Cargo.toml
              ./Cargo.lock
              ./assets
              ./src
              ./tests
              # the box width table the core shares with the view (src/boxes.rs)
              ./web/src/box-metrics.json
            ];
          };
          cargoHash = "sha256-hjlJlrqb7BTqxdnKDPXl7jx4Yw2hixlzS7A8Rip+6rU=";
          # rust-embed reads web/dist at compile time
          preBuild = ''
            mkdir -p web
            cp -r ${self.packages.${pkgs.stdenv.hostPlatform.system}.view} web/dist
          '';
          nativeBuildInputs = [ pkgs.pkg-config ];
          # the test of restoring a broken graph file from git (aim-fal.68)
          nativeCheckInputs = [ pkgs.git ];
          buildInputs = [ pkgs.openssl ];
          inherit env;
          meta = {
            description = "Interactive view of a beads issue graph";
            mainProgram = "beads-graph";
            # Links beads_rust: MIT with a rider that withholds all rights from OpenAI and Anthropic
            license = nixpkgs.lib.licenses.unfree;
            platforms = nixpkgs.lib.platforms.linux;
          };
        };
      });

      checks = forAll (pkgs: {
        inherit (self.packages.${pkgs.stdenv.hostPlatform.system}) beads-graph view paseo-plugin;
      });

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          inputsFrom = [ self.packages.${pkgs.stdenv.hostPlatform.system}.beads-graph ];
          packages = [
            pkgs.clippy
            pkgs.rustfmt
            pkgs.rust-analyzer
            pkgs.nodejs
          ];
          inherit env;
        };
      });
    };
}
