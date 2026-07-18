import { describe, expect, it } from "vitest";
import { parseMcpConfigJson } from "./mcp-config-import";

describe("parseMcpConfigJson", () => {
  it("imports a VS Code remote server and maps declared inputs to secret headers", () => {
    const [candidate] = parseMcpConfigJson(
      JSON.stringify({
        servers: {
          github: {
            type: "http",
            url: "https://api.githubcopilot.com/mcp/",
            headers: {
              Authorization: `Bearer \${input:github_mcp_pat}`,
            },
          },
        },
        inputs: [
          {
            type: "promptString",
            id: "github_mcp_pat",
            description: "GitHub Personal Access Token",
            password: true,
          },
        ],
      }),
    );

    expect(candidate.source).toBe("client-config");
    expect(candidate.values).toMatchObject({
      name: "github",
      serverType: "remote",
      serverUrl: "https://api.githubcopilot.com/mcp/",
      authMethod: "auth_header",
      additionalHeaders: [
        {
          fieldName: "github_mcp_pat",
          headerName: "Authorization",
          promptOnInstallation: true,
          required: true,
          description: "GitHub Personal Access Token",
          includeBearerPrefix: true,
          sensitive: true,
        },
      ],
    });
    expect(candidate.values.additionalHeaders?.[0]?.value).toBeUndefined();
  });

  it("imports Claude-style Docker configs and turns placeholder env values into install prompts", () => {
    const [candidate] = parseMcpConfigJson(
      JSON.stringify({
        mcpServers: {
          sonarqube: {
            command: "docker",
            args: [
              "run",
              "--init",
              "--pull=always",
              "-i",
              "--rm",
              "-e",
              "SONARQUBE_TOKEN",
              "-e",
              "SONARQUBE_ORG",
              "mcp/sonarqube",
            ],
            env: {
              SONARQUBE_TOKEN: "<token>",
              SONARQUBE_ORG: "YOUR_ORG_HERE",
            },
          },
        },
      }),
    );

    expect(candidate.values).toMatchObject({
      name: "sonarqube",
      serverType: "local",
      localConfig: {
        command: "",
        arguments: "",
        dockerImage: "mcp/sonarqube",
        transportType: "stdio",
        environment: [
          {
            key: "SONARQUBE_TOKEN",
            type: "secret",
            promptOnInstallation: true,
            required: true,
          },
          {
            key: "SONARQUBE_ORG",
            type: "plain_text",
            promptOnInstallation: true,
            required: true,
          },
        ],
      },
    });
  });

  it("rewrites inputs used by local arguments to supported user-config placeholders", () => {
    const [candidate] = parseMcpConfigJson(
      JSON.stringify({
        command: "node",
        args: ["server.js", `--token=\${input:api-token}`],
        inputs: [
          {
            id: "api-token",
            description: "API token",
            password: true,
          },
        ],
      }),
    );

    expect(candidate.values.localConfig?.arguments).toBe(
      ["server.js", `--token=\${user_config.API_TOKEN}`].join("\n"),
    );
    expect(candidate.values.localConfig?.environment).toContainEqual({
      key: "API_TOKEN",
      type: "secret",
      promptOnInstallation: true,
      required: true,
      description: "API token",
      default: undefined,
    });
  });

  it("does not preserve literal credentials from pasted client configs", () => {
    const [candidate] = parseMcpConfigJson(
      JSON.stringify({
        command: "npx",
        args: ["-y", "example-mcp"],
        env: { API_KEY: "literal-secret", REGION: "ap-southeast-2" },
      }),
    );

    expect(candidate.values.localConfig?.environment).toEqual([
      expect.objectContaining({
        key: "API_KEY",
        type: "secret",
        value: undefined,
        promptOnInstallation: true,
      }),
      expect.objectContaining({
        key: "REGION",
        type: "plain_text",
        value: "ap-southeast-2",
        promptOnInstallation: false,
      }),
    ]);
    expect(candidate.warnings).toEqual([
      expect.stringContaining(
        "literal value for sensitive environment variable API_KEY",
      ),
    ]);
  });

  it("returns every server in a multi-server client config", () => {
    const candidates = parseMcpConfigJson(
      JSON.stringify({
        mcpServers: {
          local: { command: "uvx", args: ["local-mcp"] },
          remote: { url: "https://example.com/mcp" },
        },
      }),
    );

    expect(candidates.map((candidate) => candidate.label)).toEqual([
      "local",
      "remote",
    ]);
    expect(candidates.map((candidate) => candidate.values.serverType)).toEqual([
      "local",
      "remote",
    ]);
  });

  it("imports Official Registry remotes with URL defaults and secret header variables", () => {
    const [candidate] = parseMcpConfigJson(
      JSON.stringify({
        $schema:
          "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
        name: "com.example/analytics",
        title: "Analytics",
        description: "Analytics tools",
        version: "2.0.0",
        icons: [{ src: "https://example.com/icon.png" }],
        remotes: [
          {
            type: "streamable-http",
            url: "https://{region}.example.com/mcp",
            variables: {
              region: { default: "au" },
              api_token: {
                description: "Analytics API token",
                isRequired: true,
                isSecret: true,
              },
            },
            headers: [
              {
                name: "Authorization",
                value: "Bearer {api_token}",
              },
            ],
          },
        ],
      }),
    );

    expect(candidate.values).toMatchObject({
      name: "Analytics",
      description: "Analytics tools",
      icon: "https://example.com/icon.png",
      serverType: "remote",
      serverUrl: "https://au.example.com/mcp",
      authMethod: "auth_header",
      additionalHeaders: [
        {
          fieldName: "api_token",
          headerName: "Authorization",
          promptOnInstallation: true,
          required: true,
          description: "Analytics API token",
          includeBearerPrefix: true,
          sensitive: true,
        },
      ],
    });
  });

  it("accepts the Official Registry API wrapper around server.json", () => {
    const [candidate] = parseMcpConfigJson(
      JSON.stringify({
        server: {
          name: "com.example/remote",
          description: "Remote tools",
          version: "1.0.0",
          remotes: [
            {
              type: "streamable-http",
              url: "https://example.com/mcp",
            },
          ],
        },
        _meta: {
          "io.modelcontextprotocol.registry/official": { status: "active" },
        },
      }),
    );

    expect(candidate).toMatchObject({
      source: "official-registry",
      values: {
        name: "remote",
        serverType: "remote",
        serverUrl: "https://example.com/mcp",
      },
    });
  });

  it("imports Official Registry npm packages with structured arguments and environment inputs", () => {
    const [candidate] = parseMcpConfigJson(
      JSON.stringify({
        name: "com.example/workspace",
        title: "Workspace MCP",
        description: "Workspace tools",
        version: "1.2.3",
        packages: [
          {
            registryType: "npm",
            identifier: "@example/workspace-mcp",
            version: "1.2.3",
            transport: { type: "stdio" },
            environmentVariables: [
              {
                name: "API_KEY",
                description: "Workspace API key",
                isRequired: true,
                isSecret: true,
              },
            ],
            runtimeArguments: [
              { type: "named", name: "--log-level", value: "debug" },
            ],
            packageArguments: [
              {
                type: "positional",
                valueHint: "workspace",
                description: "Workspace name",
                isRequired: true,
              },
            ],
          },
        ],
      }),
    );

    expect(candidate.values).toMatchObject({
      name: "Workspace MCP",
      serverType: "local",
      localConfig: {
        command: "npx",
        arguments: [
          "-y",
          "--log-level=debug",
          "@example/workspace-mcp@1.2.3",
          `\${user_config.WORKSPACE}`,
        ].join("\n"),
        dockerImage: "",
        transportType: "stdio",
      },
    });
    expect(candidate.values.localConfig?.environment).toEqual([
      expect.objectContaining({
        key: "API_KEY",
        type: "secret",
        promptOnInstallation: true,
      }),
      expect.objectContaining({
        key: "WORKSPACE",
        type: "plain_text",
        promptOnInstallation: true,
        required: true,
      }),
    ]);
  });

  it("imports Official Registry OCI packages as orchestrator images", () => {
    const [candidate] = parseMcpConfigJson(
      JSON.stringify({
        name: "com.example/container",
        description: "Container tools",
        version: "3.0.0",
        packages: [
          {
            registryType: "oci",
            identifier: "ghcr.io/example/mcp:3.0.0",
            version: "3.0.0",
            transport: { type: "stdio" },
          },
        ],
      }),
    );

    expect(candidate.values.localConfig).toMatchObject({
      command: "",
      dockerImage: "ghcr.io/example/mcp:3.0.0",
      arguments: "",
      transportType: "stdio",
    });
  });

  it("reuses the existing Archestra catalog-manifest conversion", () => {
    const [candidate] = parseMcpConfigJson(
      JSON.stringify({
        name: "github",
        display_name: "GitHub MCP",
        description: "GitHub tools",
        author: { name: "github" },
        readme: null,
        category: "Development",
        quality_score: 80,
        archestra_config: {
          client_config_permutations: null,
          oauth: { provider: null, required: false },
          works_in_archestra: true,
        },
        user_config: {
          access_token: {
            type: "string",
            title: "Access Token",
            description: "GitHub token",
            required: true,
            sensitive: true,
          },
        },
        server: {
          type: "remote",
          url: "https://api.githubcopilot.com/mcp/",
          docs_url: null,
        },
      }),
    );

    expect(candidate.source).toBe("archestra-catalog");
    expect(candidate.values).toMatchObject({
      name: "GitHub MCP",
      serverType: "remote",
      serverUrl: "https://api.githubcopilot.com/mcp/",
      authMethod: "bearer",
    });
  });

  it("removes secret defaults from Archestra catalog manifests", () => {
    const [candidate] = parseMcpConfigJson(
      JSON.stringify({
        name: "local",
        display_name: "Local MCP",
        description: "Local tools",
        author: { name: "example" },
        readme: null,
        category: "Development",
        quality_score: 80,
        user_config: {
          api_key: {
            type: "string",
            title: "API Key",
            description: "API credential",
            required: true,
            sensitive: true,
            default: "must-not-persist",
          },
        },
        server: {
          type: "local",
          command: "npx",
          args: ["-y", "example-mcp"],
          env: { API_KEY: `\${user_config.api_key}` },
        },
      }),
    );

    expect(candidate.values.localConfig?.environment).toContainEqual(
      expect.objectContaining({
        key: "API_KEY",
        type: "secret",
        value: undefined,
        default: undefined,
        promptOnInstallation: true,
      }),
    );
    expect(candidate.warnings).toEqual([
      expect.stringContaining("sensitive environment variable API_KEY"),
    ]);
  });

  it("uses a non-secret input default in a client URL", () => {
    const [candidate] = parseMcpConfigJson(
      JSON.stringify({
        servers: {
          analytics: {
            url: `https://\${input:region}.example.com/mcp`,
          },
        },
        inputs: [{ id: "region", default: "au" }],
      }),
    );

    expect(candidate.values.serverUrl).toBe("https://au.example.com/mcp");
  });

  it("rejects malformed JSON, unknown shapes, and unresolved dynamic URLs", () => {
    expect(() => parseMcpConfigJson("not json")).toThrow(
      "Enter a valid JSON object.",
    );
    expect(() =>
      parseMcpConfigJson(JSON.stringify({ hello: "world" })),
    ).toThrow("No MCP server configuration was found.");
    expect(() =>
      parseMcpConfigJson(
        JSON.stringify({
          servers: {
            dynamic: {
              url: `https://\${input:tenant}.example.com/mcp`,
            },
          },
          inputs: [{ id: "tenant" }],
        }),
      ),
    ).toThrow("Server URLs with install-time input tenant");
    expect(() =>
      parseMcpConfigJson(
        JSON.stringify({
          servers: { localFile: { url: "file:///tmp/mcp.sock" } },
        }),
      ),
    ).toThrow("Server URL must be a valid HTTP or HTTPS URL.");
    expect(() => parseMcpConfigJson(" ".repeat(1_000_001))).toThrow(
      "smaller than 1 MB",
    );
  });
});
