@0x9fd2f8364b886dd1;

using Spk = import "/sandstorm/package.capnp";

const pkgdef :Spk.PackageDefinition = (
  id = "wzu64sa8fd2lnvfgq50m53blqqfxocbsnq9th0sa4qc02ugtfajl",

  manifest = (
    appTitle = (defaultText = "Pi"),
    appVersion = 0,
    appMarketingVersion = (defaultText = "0.1.0"),

    actions = [
      (
        nounPhrase = (defaultText = "terminal"),
        command = .myCommand,
      ),
    ],
    continueCommand = .myCommand,

    metadata = (
      icons = (),
      website = "https://pi.dev",
      codeUrl = "https://github.com/mariozechner/pi-coding-agent",
      license = (none = void),
      categories = [],
      author = (
        contactEmail = "michael@example.com",
        upstreamAuthor = "Mario Zechner",
      ),
      shortDescription = (defaultText = "Pi coding agent in a web terminal"),
      screenshots = [],
    ),
  ),

  sourceMap = (
    searchPath = [
      (sourcePath = "."),
      (
        sourcePath = "/",
        hidePaths = [
          "home",
          "proc",
          "sys",
          "etc/passwd",
          "etc/hosts",
          "etc/host.conf",
          "etc/nsswitch.conf",
          "etc/resolv.conf",
        ],
      ),
    ],
  ),

  fileList = "sandstorm-files.list",
  alwaysInclude = [
    "/opt/app/package.json",
    "/opt/app/package-lock.json",
    "/opt/app/server.js",
    "/opt/app/public",
    "/opt/app/node_modules",
  ],

  bridgeConfig = (
    viewInfo = (
      permissions = [],
      roles = [
        (
          title = (defaultText = "user"),
          permissions = [],
          verbPhrase = (defaultText = "can use Pi"),
          description = (defaultText = "Users can connect an LLM capability and use the Pi coding agent terminal."),
        ),
      ],
    ),
  ),
);

const myCommand :Spk.Manifest.Command = (
  argv = ["/sandstorm-http-bridge", "8000", "--", "/bin/bash", "/opt/app/.sandstorm/launcher.sh"],
  environ = [
    (key = "PATH", value = "/opt/app/node_modules/.bin:/usr/local/bin:/usr/bin:/bin"),
    (key = "SANDSTORM", value = "1"),
    (key = "PI_WEB_DATA_ROOT", value = "/var"),
  ],
);
