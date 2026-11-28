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
        beads-graph = pkgs.rustPlatform.buildRustPackage {
          pname = "beads-graph";
          version = (nixpkgs.lib.importTOML ./Cargo.toml).package.version;
          src = nixpkgs.lib.fileset.toSource {
            root = ./.;
            fileset = nixpkgs.lib.fileset.unions [
              ./Cargo.toml
              ./Cargo.lock
              ./src
              ./tests
            ];
          };
          cargoHash = "sha256-9/j7SHQYulqDbLqB1Vmay3H80oxie7hjPRrUcx7MSAQ=";
          nativeBuildInputs = [ pkgs.pkg-config ];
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
        inherit (self.packages.${pkgs.stdenv.hostPlatform.system}) beads-graph;
      });

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          inputsFrom = [ self.packages.${pkgs.stdenv.hostPlatform.system}.beads-graph ];
          packages = [
            pkgs.clippy
            pkgs.rustfmt
            pkgs.rust-analyzer
          ];
          inherit env;
        };
      });
    };
}
