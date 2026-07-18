import type { archestraCatalogTypes } from "@archestra/shared";
import type { McpCatalogFormValues } from "./mcp-catalog-form.types";
import {
  createMcpCatalogFormValues,
  transformExternalCatalogToFormValues,
} from "./mcp-catalog-form.utils";

type JsonObject = Record<string, unknown>;
type LocalConfig = NonNullable<McpCatalogFormValues["localConfig"]>;
type EnvironmentVariable = LocalConfig["environment"][number];
type AdditionalHeader = NonNullable<
  McpCatalogFormValues["additionalHeaders"]
>[number];

const MAX_MCP_CONFIG_JSON_LENGTH = 1_000_000;

type InputDefinition = {
  id: string;
  description: string;
  sensitive: boolean;
  required: boolean;
  defaultValue?: string | number | boolean;
  type: EnvironmentVariable["type"];
};

export type McpConfigImportCandidate = {
  label: string;
  source: "client-config" | "official-registry" | "archestra-catalog";
  values: McpCatalogFormValues;
  warnings: string[];
};

export function parseMcpConfigJson(
  rawJson: string,
): McpConfigImportCandidate[] {
  if (rawJson.length > MAX_MCP_CONFIG_JSON_LENGTH) {
    throw new Error("The imported configuration must be smaller than 1 MB.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("Enter a valid JSON object.");
  }

  if (!isObject(parsed)) {
    throw new Error("The imported configuration must be a JSON object.");
  }

  let candidates: McpConfigImportCandidate[];
  if (isArchestraManifest(parsed)) {
    const values = transformExternalCatalogToFormValues(
      parsed as archestraCatalogTypes.ArchestraMcpServerManifest,
    );
    candidates = [
      {
        label: values.name,
        source: "archestra-catalog",
        values,
        warnings: [],
      },
    ];
  } else if (isOfficialRegistryManifest(parsed)) {
    candidates = parseOfficialRegistryManifest(parsed);
  } else if (
    isObject(parsed.server) &&
    isOfficialRegistryManifest(parsed.server)
  ) {
    candidates = parseOfficialRegistryManifest(parsed.server);
  } else {
    candidates = parseClientConfig(parsed);
  }

  return candidates.map(sanitizeImportedCredentials);
}

function parseClientConfig(root: JsonObject): McpConfigImportCandidate[] {
  const inputDefinitions = parseClientInputDefinitions(root.inputs);
  const serverEntries = getClientServerEntries(root);

  if (serverEntries.length === 0) {
    throw new Error(
      "No MCP server configuration was found. Use a server object or an mcpServers/servers map.",
    );
  }

  return serverEntries.map(([entryName, server]) =>
    parseClientServer({ entryName, server, inputDefinitions }),
  );
}

function sanitizeImportedCredentials(
  candidate: McpConfigImportCandidate,
): McpConfigImportCandidate {
  const { values, warnings } = candidate;
  if (values.localConfig) {
    values.localConfig.environment = values.localConfig.environment.map(
      (environmentVariable) => {
        if (
          environmentVariable.type !== "secret" ||
          (environmentVariable.value === undefined &&
            environmentVariable.default === undefined)
        ) {
          return environmentVariable;
        }
        warnings.push(
          `A literal value for sensitive environment variable ${environmentVariable.key} was removed; it will be requested during installation.`,
        );
        return {
          ...environmentVariable,
          value: undefined,
          default: undefined,
          promptOnInstallation: true,
          required: true,
        };
      },
    );
  }

  if (values.oauthConfig?.client_secret) {
    warnings.push(
      "A pasted OAuth client secret was removed; enter it through the credential field before saving.",
    );
    values.oauthConfig.client_secret = "";
  }

  return candidate;
}

function getClientServerEntries(root: JsonObject): Array<[string, JsonObject]> {
  for (const wrapperName of ["mcpServers", "servers"]) {
    const wrapper = root[wrapperName];
    if (isObject(wrapper)) {
      return Object.entries(wrapper).filter(
        (entry): entry is [string, JsonObject] => isObject(entry[1]),
      );
    }
  }

  if (looksLikeClientServer(root)) {
    return [[getString(root, "name") ?? deriveServerName(root), root]];
  }

  const entries = Object.entries(root).filter(
    (entry): entry is [string, JsonObject] =>
      entry[0] !== "inputs" &&
      isObject(entry[1]) &&
      looksLikeClientServer(entry[1]),
  );
  return entries;
}

function parseClientServer(params: {
  entryName: string;
  server: JsonObject;
  inputDefinitions: Map<string, InputDefinition>;
}): McpConfigImportCandidate {
  const { entryName, server, inputDefinitions } = params;
  const values = createMcpCatalogFormValues();
  const warnings: string[] = [];
  values.name = getString(server, "name") ?? entryName;
  values.description = getString(server, "description") ?? "";

  const url = getString(server, "url");
  const command = getString(server, "command");
  if (url && !command) {
    values.serverType = "remote";
    values.serverUrl = resolveClientUrl(url, inputDefinitions);
    values.additionalHeaders = parseClientHeaders({
      headers: server.headers,
      inputDefinitions,
      warnings,
    });
    if (values.additionalHeaders.some((header) => header.includeBearerPrefix)) {
      values.authMethod = "auth_header";
    }
  } else if (command) {
    values.serverType = "local";
    const environment = parseClientEnvironment({
      environment: server.env ?? server.environment,
      inputDefinitions,
      warnings,
    });
    const args = getStringArray(server.args ?? server.arguments, "arguments");
    const resolvedArgs = args.map((argument, index) =>
      resolveClientArgument({
        argument,
        index,
        inputDefinitions,
        environment,
      }),
    );
    const dockerImage =
      command === "docker" ? findDockerImage(resolvedArgs) : undefined;

    values.localConfig = {
      ...values.localConfig,
      command: dockerImage ? "" : command,
      arguments: dockerImage
        ? getDockerContainerArguments(resolvedArgs, dockerImage).join("\n")
        : resolvedArgs.join("\n"),
      dockerImage: dockerImage ?? "",
      transportType: normalizeLocalTransport(server.type),
      environment,
    };
  } else {
    throw new Error(
      `Server "${entryName}" must define either a URL or a command.`,
    );
  }

  return {
    label: values.name,
    source: "client-config",
    values,
    warnings,
  };
}

function parseOfficialRegistryManifest(
  manifest: JsonObject,
): McpConfigImportCandidate[] {
  const candidates: McpConfigImportCandidate[] = [];
  const name =
    getString(manifest, "title") ??
    getString(manifest, "name")?.split("/").at(-1) ??
    "Imported MCP Server";
  const description = getString(manifest, "description") ?? "";
  const icon = getOfficialIcon(manifest.icons);

  for (const [index, remote] of getObjectArray(manifest.remotes).entries()) {
    const url = getString(remote, "url");
    if (!url) {
      throw new Error(`Official Registry remote ${index + 1} has no URL.`);
    }
    const remoteType = getString(remote, "type");
    if (remoteType !== "streamable-http" && remoteType !== "sse") {
      throw new Error(
        `Official Registry remote ${index + 1} has unsupported transport type "${remoteType ?? "unknown"}".`,
      );
    }
    const warnings: string[] = [];
    const values = createMcpCatalogFormValues();
    values.name =
      getObjectArray(manifest.remotes).length > 1
        ? `${name} (${getString(remote, "type") ?? index + 1})`
        : name;
    values.description = description;
    values.icon = icon;
    values.serverType = "remote";
    values.serverUrl = resolveOfficialUrl(url, remote.variables);
    values.additionalHeaders = parseOfficialHeaders(
      remote.headers,
      warnings,
      remote.variables,
    );
    if (values.additionalHeaders.some((header) => header.includeBearerPrefix)) {
      values.authMethod = "auth_header";
    }
    candidates.push({
      label: values.name,
      source: "official-registry",
      values,
      warnings,
    });
  }

  for (const [index, packageConfig] of getObjectArray(
    manifest.packages,
  ).entries()) {
    candidates.push(
      parseOfficialPackage({
        packageConfig,
        index,
        packageCount: getObjectArray(manifest.packages).length,
        name,
        description,
        icon,
      }),
    );
  }

  if (candidates.length === 0) {
    throw new Error(
      "The Official Registry manifest has no supported remotes or packages.",
    );
  }
  return candidates;
}

function parseOfficialPackage(params: {
  packageConfig: JsonObject;
  index: number;
  packageCount: number;
  name: string;
  description: string;
  icon: string | null;
}): McpConfigImportCandidate {
  const { packageConfig, index, packageCount, name, description, icon } =
    params;
  const registryType = getString(packageConfig, "registryType")?.toLowerCase();
  const identifier = getString(packageConfig, "identifier");
  const version = getString(packageConfig, "version");
  if (!registryType || !identifier) {
    throw new Error(
      `Official Registry package ${index + 1} has no registryType or identifier.`,
    );
  }
  if (registryType === "mcpb") {
    throw new Error(
      "MCPB packages cannot be imported because the orchestrator cannot verify and unpack MCPB downloads.",
    );
  }

  const transport = isObject(packageConfig.transport)
    ? packageConfig.transport
    : {};
  const transportType = getString(transport, "type") ?? "stdio";
  if (
    transportType !== "stdio" &&
    transportType !== "streamable-http" &&
    transportType !== "sse"
  ) {
    throw new Error(
      `Official Registry package ${index + 1} has unsupported transport type "${transportType}".`,
    );
  }
  if (transportType === "sse") {
    throw new Error(
      "Local SSE packages cannot be imported because the orchestrator supports stdio and streamable-http transports.",
    );
  }

  const warnings: string[] = [];
  const environment = parseOfficialEnvironment(
    packageConfig.environmentVariables,
  );
  const runtimeArguments = parseOfficialArguments({
    argumentsValue: packageConfig.runtimeArguments,
    environment,
    prefix: "RUNTIME_ARGUMENT",
  });
  const packageArguments = parseOfficialArguments({
    argumentsValue: packageConfig.packageArguments,
    environment,
    prefix: "PACKAGE_ARGUMENT",
  });
  const runtimeHint = getString(packageConfig, "runtimeHint");
  const packageReference = version
    ? getVersionedPackageReference({ registryType, identifier, version })
    : identifier;
  const values = createMcpCatalogFormValues();
  values.name = packageCount > 1 ? `${name} (${registryType})` : name;
  values.description = description;
  values.icon = icon;
  values.serverType = "local";

  let command =
    registryType === "oci"
      ? ""
      : (runtimeHint ?? getDefaultRuntime(registryType));
  let dockerImage = "";
  let argumentsList: string[];
  if (registryType === "oci") {
    command = "";
    dockerImage = packageReference;
    argumentsList = [...runtimeArguments, ...packageArguments];
  } else {
    argumentsList = [
      ...getRuntimePrefixArguments(registryType, runtimeHint),
      ...runtimeArguments,
      packageReference,
      ...packageArguments,
    ];
  }

  const httpUrl = getString(transport, "url");
  if (transportType === "streamable-http" && !httpUrl) {
    throw new Error(
      `Official Registry package ${index + 1} has no streamable-http URL.`,
    );
  }
  const httpUrlConfig =
    transportType === "streamable-http" && httpUrl
      ? parseLocalHttpUrl(httpUrl)
      : undefined;
  values.localConfig = {
    ...values.localConfig,
    command,
    arguments: argumentsList.join("\n"),
    dockerImage,
    transportType:
      transportType === "streamable-http" ? "streamable-http" : "stdio",
    httpPort: httpUrlConfig?.port ?? "",
    httpPath: httpUrlConfig?.path ?? "/mcp",
    environment,
  };

  return {
    label: values.name,
    source: "official-registry",
    values,
    warnings,
  };
}

function parseClientInputDefinitions(
  value: unknown,
): Map<string, InputDefinition> {
  const definitions = new Map<string, InputDefinition>();
  if (!Array.isArray(value)) return definitions;

  for (const item of value) {
    if (!isObject(item)) continue;
    const id = getString(item, "id");
    if (!id) continue;
    const defaultValue = getPrimitive(item.default);
    definitions.set(id, {
      id,
      description: getString(item, "description") ?? `Value for ${id}`,
      sensitive: item.password === true || isSensitiveKey(id),
      required: item.required !== false,
      defaultValue,
      type: getEnvironmentType(
        item,
        item.password === true || isSensitiveKey(id),
      ),
    });
  }
  return definitions;
}

function parseClientEnvironment(params: {
  environment: unknown;
  inputDefinitions: Map<string, InputDefinition>;
  warnings: string[];
}): EnvironmentVariable[] {
  const { environment, inputDefinitions, warnings } = params;
  if (!isObject(environment)) return [];

  return Object.entries(environment).map(([key, rawValue]) => {
    const value = primitiveToString(rawValue);
    const input = getInputForValue(value, inputDefinitions);
    const prompt =
      Boolean(input) || isPlaceholder(value) || isSensitiveKey(key);
    const sensitive = input?.sensitive ?? isSensitiveKey(key);
    if (prompt && value && !isPlaceholder(value) && !input) {
      warnings.push(
        `A literal value for sensitive environment variable ${key} was removed; it will be requested during installation.`,
      );
    }
    return {
      key,
      type: input?.type ?? (sensitive ? "secret" : "plain_text"),
      value: prompt ? undefined : value,
      promptOnInstallation: prompt,
      required: prompt ? (input?.required ?? true) : false,
      description: input?.description ?? (prompt ? `Value for ${key}` : ""),
      default: input?.defaultValue,
    };
  });
}

function parseOfficialEnvironment(value: unknown): EnvironmentVariable[] {
  const environment: EnvironmentVariable[] = [];
  for (const item of getObjectArray(value)) {
    const key = getString(item, "name");
    if (!key) continue;
    const sensitive = item.isSecret === true || isSensitiveKey(key);
    environment.push({
      key,
      type: getEnvironmentType(item, sensitive),
      value: getString(item, "value"),
      promptOnInstallation: getString(item, "value") === undefined,
      required: item.isRequired === true,
      description: getString(item, "description") ?? `Value for ${key}`,
      default: getPrimitive(item.default),
    });
  }
  return environment;
}

function parseClientHeaders(params: {
  headers: unknown;
  inputDefinitions: Map<string, InputDefinition>;
  warnings: string[];
}): AdditionalHeader[] {
  const { headers, inputDefinitions, warnings } = params;
  if (!isObject(headers)) return [];
  return Object.entries(headers).map(([headerName, rawValue], index) => {
    const value = primitiveToString(rawValue);
    const unprefixedValue = value.match(/^Bearer\s+(.+)$/i)?.[1] ?? value;
    const input = getInputForValue(unprefixedValue, inputDefinitions);
    return buildHeader({
      headerName,
      value,
      input,
      index,
      warnings,
    });
  });
}

function parseOfficialHeaders(
  value: unknown,
  warnings: string[],
  remoteVariables: unknown,
): AdditionalHeader[] {
  return getObjectArray(value)
    .map((item, index) => {
      const headerName = getString(item, "name");
      if (!headerName) return null;
      const defaultInput: InputDefinition = {
        id: normalizeFieldName(headerName),
        description:
          getString(item, "description") ?? `Value for ${headerName}`,
        sensitive: item.isSecret === true || isSensitiveKey(headerName),
        required: item.isRequired === true,
        defaultValue: getPrimitive(item.default),
        type: "plain_text",
      };
      const fixedValue = getString(item, "value");
      const variableName = fixedValue?.match(
        /^(?:Bearer\s+)?\{([^}]+)\}$/i,
      )?.[1];
      const variable = variableName
        ? (getObjectProperty(item.variables, variableName) ??
          getObjectProperty(remoteVariables, variableName))
        : undefined;
      const input = variable
        ? {
            id: normalizeFieldName(variableName ?? headerName),
            description:
              getString(variable, "description") ?? defaultInput.description,
            sensitive: variable.isSecret === true || defaultInput.sensitive,
            required: variable.isRequired === true,
            defaultValue: getPrimitive(variable.default),
            type: getEnvironmentType(
              variable,
              variable.isSecret === true || defaultInput.sensitive,
            ),
          }
        : defaultInput;
      return buildHeader({
        headerName,
        value: fixedValue ?? "",
        input:
          fixedValue === undefined ||
          variable !== undefined ||
          item.isSecret === true
            ? input
            : undefined,
        index,
        warnings,
      });
    })
    .filter((item): item is AdditionalHeader => item !== null);
}

function buildHeader(params: {
  headerName: string;
  value: string;
  input?: InputDefinition;
  index: number;
  warnings: string[];
}): AdditionalHeader {
  const { headerName, input, index, warnings } = params;
  const bearerValue = params.value.match(/^Bearer\s+(.+)$/i)?.[1];
  const value = bearerValue ?? params.value;
  const prompt =
    Boolean(input) || isPlaceholder(value) || isSensitiveKey(headerName);
  const sensitive =
    input?.sensitive ??
    (isSensitiveKey(headerName) || bearerValue !== undefined);
  if (prompt && value && !isPlaceholder(value) && !input) {
    warnings.push(
      `A literal value for sensitive header ${headerName} was removed; it will be requested during installation.`,
    );
  }

  return {
    fieldName: input?.id ?? `${normalizeFieldName(headerName)}_${index + 1}`,
    headerName,
    promptOnInstallation: prompt,
    required: prompt ? (input?.required ?? true) : false,
    value: prompt ? undefined : value,
    description:
      input?.description ?? (prompt ? `Value for ${headerName}` : ""),
    includeBearerPrefix: bearerValue !== undefined,
    sensitive: prompt ? sensitive : false,
  };
}

function parseOfficialArguments(params: {
  argumentsValue: unknown;
  environment: EnvironmentVariable[];
  prefix: string;
}): string[] {
  const { argumentsValue, environment, prefix } = params;
  return getObjectArray(argumentsValue).map((argument, index) => {
    const type = getString(argument, "type");
    const argumentName =
      getString(argument, "name") ??
      getString(argument, "valueHint") ??
      `${prefix}_${index + 1}`;
    const resolvedValue = resolveOfficialInput({
      input: argument,
      fieldName: normalizeEnvironmentKey(argumentName),
      environment,
    });
    return type === "named" && getString(argument, "name")
      ? `${getString(argument, "name")}=${resolvedValue}`
      : resolvedValue;
  });
}

function resolveOfficialInput(params: {
  input: JsonObject;
  fieldName: string;
  environment: EnvironmentVariable[];
}): string {
  const { input, fieldName, environment } = params;
  const fixedValue = getString(input, "value");
  if (fixedValue !== undefined) {
    return replaceOfficialVariables({
      template: fixedValue,
      variables: input.variables,
      environment,
    });
  }

  ensurePromptEnvironment({
    environment,
    key: fieldName,
    input,
  });
  return `\${user_config.${fieldName}}`;
}

function replaceOfficialVariables(params: {
  template: string;
  variables: unknown;
  environment: EnvironmentVariable[];
}): string {
  const { template, variables, environment } = params;
  if (!isObject(variables)) return template;
  return template.replace(/\{([^}]+)\}/g, (match, variableName: string) => {
    const input = variables[variableName];
    if (!isObject(input)) return match;
    const fixedValue = getString(input, "value");
    if (fixedValue !== undefined) return fixedValue;
    const key = normalizeEnvironmentKey(variableName);
    ensurePromptEnvironment({ environment, key, input });
    return `\${user_config.${key}}`;
  });
}

function resolveClientArgument(params: {
  argument: string;
  index: number;
  inputDefinitions: Map<string, InputDefinition>;
  environment: EnvironmentVariable[];
}): string {
  const { argument, index, inputDefinitions, environment } = params;
  let foundInput = false;
  const replaced = argument.replace(
    /\$\{input:([^}]+)\}/g,
    (_match, inputId: string) => {
      foundInput = true;
      const key = normalizeEnvironmentKey(inputId);
      ensurePromptEnvironment({
        environment,
        key,
        definition: inputDefinitions.get(inputId),
      });
      return `\${user_config.${key}}`;
    },
  );
  if (!foundInput && isPlaceholder(argument)) {
    const key = `ARGUMENT_${index + 1}`;
    ensurePromptEnvironment({ environment, key });
    return `\${user_config.${key}}`;
  }
  return replaced;
}

function ensurePromptEnvironment(params: {
  environment: EnvironmentVariable[];
  key: string;
  input?: JsonObject;
  definition?: InputDefinition;
}): void {
  const { environment, key, input, definition } = params;
  if (environment.some((item) => item.key === key)) return;
  const sensitive =
    definition?.sensitive ??
    (input
      ? input.isSecret === true || isSensitiveKey(key)
      : isSensitiveKey(key));
  environment.push({
    key,
    type:
      definition?.type ??
      (input
        ? getEnvironmentType(input, sensitive)
        : sensitive
          ? "secret"
          : "plain_text"),
    promptOnInstallation: true,
    required:
      definition?.required ?? (input ? input.isRequired === true : true),
    description:
      definition?.description ??
      (input ? getString(input, "description") : undefined) ??
      `Value for ${key}`,
    default:
      definition?.defaultValue ??
      (input ? getPrimitive(input.default) : undefined),
  });
}

function resolveClientUrl(
  url: string,
  inputDefinitions: Map<string, InputDefinition>,
): string {
  const unresolvedInput = url.match(/\$\{input:([^}]+)\}/);
  if (!unresolvedInput) return validateHttpUrl(url, "Server URL");
  const definition = inputDefinitions.get(unresolvedInput[1]);
  if (definition?.defaultValue !== undefined && !definition.sensitive) {
    return validateHttpUrl(
      url.replace(unresolvedInput[0], String(definition.defaultValue)),
      "Server URL",
    );
  }
  throw new Error(
    `Server URLs with install-time input ${unresolvedInput[1]} cannot be imported safely.`,
  );
}

function resolveOfficialUrl(url: string, variables: unknown): string {
  const resolvedUrl = isObject(variables)
    ? url.replace(/\{([^}]+)\}/g, (_match, variableName: string) => {
        const input = variables[variableName];
        if (!isObject(input)) {
          throw new Error(
            `Remote URL variable ${variableName} has no definition.`,
          );
        }
        const value = getString(input, "value") ?? getString(input, "default");
        if (!value || input.isSecret === true) {
          throw new Error(
            `Remote URL variable ${variableName} needs an install-time value, which the registry form cannot represent safely.`,
          );
        }
        return value;
      })
    : url;
  return validateHttpUrl(resolvedUrl, "Official Registry remote URL");
}

function getVersionedPackageReference(params: {
  registryType: string;
  identifier: string;
  version: string;
}): string {
  const { registryType, identifier, version } = params;
  if (registryType === "pypi") return `${identifier}==${version}`;
  if (registryType === "oci") {
    const imageName = identifier.split("/").at(-1) ?? identifier;
    return imageName.includes(":") || identifier.includes("@sha256:")
      ? identifier
      : `${identifier}:${version}`;
  }
  return `${identifier}@${version}`;
}

function getDefaultRuntime(registryType: string): string {
  const commands: Record<string, string> = {
    npm: "npx",
    pypi: "uvx",
    nuget: "dnx",
  };
  const command = commands[registryType];
  if (!command) {
    throw new Error(
      `Official Registry package type "${registryType}" needs a runtimeHint before it can be imported.`,
    );
  }
  return command;
}

function getRuntimePrefixArguments(
  registryType: string,
  runtimeHint: string | undefined,
): string[] {
  const runtime = runtimeHint ?? getDefaultRuntime(registryType);
  return registryType === "npm" && runtime === "npx" ? ["-y"] : [];
}

function parseLocalHttpUrl(url: string): { port: string; path: string } {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Unsupported URL protocol");
    }
    return {
      port: parsed.port || (parsed.protocol === "https:" ? "443" : "80"),
      path: parsed.pathname || "/mcp",
    };
  } catch {
    throw new Error(
      `Local streamable-http transport has an invalid URL: ${url}`,
    );
  }
}

function validateHttpUrl(url: string, fieldName: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return url;
    }
  } catch {
    // Fall through to the field-specific error below.
  }
  throw new Error(`${fieldName} must be a valid HTTP or HTTPS URL.`);
}

function findDockerImage(args: string[]): string | undefined {
  const runIndex = args.indexOf("run");
  if (runIndex === -1) return undefined;
  const flagsWithValues = new Set([
    "-e",
    "--env",
    "--env-file",
    "--name",
    "-p",
    "--publish",
    "-v",
    "--volume",
    "--network",
    "--entrypoint",
    "--user",
    "--workdir",
    "--mount",
    "--label",
    "--add-host",
    "--platform",
  ]);
  for (let index = runIndex + 1; index < args.length; index += 1) {
    const item = args[index];
    if (flagsWithValues.has(item)) {
      index += 1;
      continue;
    }
    if (item.startsWith("-")) continue;
    return item;
  }
  return undefined;
}

function getDockerContainerArguments(
  args: string[],
  dockerImage: string,
): string[] {
  return args.slice(args.indexOf(dockerImage) + 1);
}

function normalizeLocalTransport(value: unknown): "stdio" | "streamable-http" {
  return value === "http" || value === "streamable-http"
    ? "streamable-http"
    : "stdio";
}

function getInputForValue(
  value: string,
  definitions: Map<string, InputDefinition>,
): InputDefinition | undefined {
  const inputId = value.match(/^\$\{input:([^}]+)\}$/)?.[1];
  return inputId ? definitions.get(inputId) : undefined;
}

function getEnvironmentType(
  value: JsonObject,
  sensitive: boolean,
): EnvironmentVariable["type"] {
  if (sensitive) return "secret";
  const format = getString(value, "format") ?? getString(value, "type");
  if (format === "boolean") return "boolean";
  if (format === "number") return "number";
  return "plain_text";
}

function getOfficialIcon(value: unknown): string | null {
  const firstIcon = getObjectArray(value)[0];
  return firstIcon ? (getString(firstIcon, "src") ?? null) : null;
}

function deriveServerName(server: JsonObject): string {
  const command = getString(server, "command");
  if (command) return command;
  const url = getString(server, "url");
  if (url) {
    try {
      return new URL(url).hostname;
    } catch {
      return "Imported MCP Server";
    }
  }
  return "Imported MCP Server";
}

function normalizeFieldName(value: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "value"
  );
}

function normalizeEnvironmentKey(value: string): string {
  return (
    value
      .replace(/^--?/, "")
      .replace(/[^A-Za-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .toUpperCase() || "VALUE"
  );
}

function isPlaceholder(value: string): boolean {
  const normalized = value.trim();
  return (
    normalized.length === 0 ||
    /^<[^>]+>$/.test(normalized) ||
    /^\{[^}]+\}$/.test(normalized) ||
    /^\$\{(?:input:|env:|user_config\.)?[^}]+\}$/.test(normalized) ||
    /^\{\{[^}]+\}\}$/.test(normalized) ||
    /^(?:YOUR[_-].+|.+[_-]HERE|CHANGE[_-]?ME|REPLACE[_-]?ME)$/i.test(normalized)
  );
}

function isSensitiveKey(value: string): boolean {
  return /(?:token|secret|password|passwd|api[_-]?key|credential|private[_-]?key)/i.test(
    value,
  );
}

function looksLikeClientServer(value: JsonObject): boolean {
  return (
    typeof value.command === "string" ||
    typeof value.url === "string" ||
    Array.isArray(value.args) ||
    isObject(value.env)
  );
}

function isArchestraManifest(value: JsonObject): boolean {
  return (
    isObject(value.server) &&
    (value.server.type === "local" || value.server.type === "remote") &&
    ("archestra_config" in value ||
      "user_config" in value ||
      "oauth_config" in value ||
      "display_name" in value)
  );
}

function isOfficialRegistryManifest(value: JsonObject): boolean {
  return (
    Array.isArray(value.packages) ||
    Array.isArray(value.remotes) ||
    (typeof value.$schema === "string" &&
      value.$schema.includes("modelcontextprotocol.io/schemas"))
  );
}

function getStringArray(value: unknown, fieldName: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${fieldName} must be an array of strings.`);
  }
  return value;
}

function getObjectArray(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

function getObjectProperty(
  value: unknown,
  key: string,
): JsonObject | undefined {
  if (!isObject(value)) return undefined;
  const property = value[key];
  return isObject(property) ? property : undefined;
}

function getString(value: JsonObject, key: string): string | undefined {
  const item = value[key];
  return typeof item === "string" ? item : undefined;
}

function getPrimitive(value: unknown): string | number | boolean | undefined {
  return typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
    ? value
    : undefined;
}

function primitiveToString(value: unknown): string {
  const primitive = getPrimitive(value);
  return primitive === undefined ? "" : String(primitive);
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
