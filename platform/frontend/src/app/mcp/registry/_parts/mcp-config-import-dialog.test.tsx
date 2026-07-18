import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { McpConfigImportDialog } from "./mcp-config-import-dialog";

function renderDialog(localMcpEnabled: boolean) {
  const onImport = vi.fn();
  const onOpenChange = vi.fn();
  render(
    <McpConfigImportDialog
      open
      localMcpEnabled={localMcpEnabled}
      onImport={onImport}
      onOpenChange={onOpenChange}
    />,
  );
  return { onImport, onOpenChange };
}

describe("McpConfigImportDialog", () => {
  it("reviews and imports a remote client configuration", async () => {
    const user = userEvent.setup();
    const { onImport, onOpenChange } = renderDialog(true);

    fireEvent.change(screen.getByLabelText("Configuration JSON"), {
      target: {
        value: JSON.stringify({
          servers: {
            analytics: { url: "https://analytics.example.com/mcp" },
          },
        }),
      },
    });
    await user.click(screen.getByRole("button", { name: "Review import" }));

    expect(screen.getByText("https://analytics.example.com/mcp")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Use configuration" }));

    expect(onImport).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "analytics",
        serverType: "remote",
        serverUrl: "https://analytics.example.com/mcp",
      }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("does not allow a local import when the orchestrator runtime is unavailable", async () => {
    const user = userEvent.setup();
    const { onImport } = renderDialog(false);

    fireEvent.change(screen.getByLabelText("Configuration JSON"), {
      target: {
        value: JSON.stringify({
          mcpServers: {
            filesystem: { command: "npx", args: ["-y", "server-filesystem"] },
          },
        }),
      },
    });
    await user.click(screen.getByRole("button", { name: "Review import" }));

    expect(screen.getByText("Self-hosted import unavailable")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Use configuration" }),
    ).toBeDisabled();
    expect(onImport).not.toHaveBeenCalled();
  });
});
