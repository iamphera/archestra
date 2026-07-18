"use client";

import { AlertTriangle, FileJson } from "lucide-react";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { LOCAL_MCP_DISABLED_MESSAGE } from "@/consts";
import type { McpCatalogFormValues } from "./mcp-catalog-form.types";
import {
  type McpConfigImportCandidate,
  parseMcpConfigJson,
} from "./mcp-config-import";

type McpConfigImportDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImport: (values: McpCatalogFormValues) => void;
  localMcpEnabled: boolean;
};

export function McpConfigImportDialog({
  open,
  onOpenChange,
  onImport,
  localMcpEnabled,
}: McpConfigImportDialogProps) {
  const [json, setJson] = useState("");
  const [candidates, setCandidates] = useState<McpConfigImportCandidate[]>([]);
  const [selectedIndex, setSelectedIndex] = useState("0");
  const [error, setError] = useState<string | null>(null);
  const selectedCandidate = candidates[Number(selectedIndex)];
  const localImportUnavailable =
    selectedCandidate?.values.serverType === "local" && !localMcpEnabled;

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) reset();
    onOpenChange(nextOpen);
  };

  const handleParse = () => {
    try {
      const parsedCandidates = parseMcpConfigJson(json);
      setCandidates(parsedCandidates);
      const firstAvailableIndex = parsedCandidates.findIndex(
        (candidate) =>
          localMcpEnabled || candidate.values.serverType !== "local",
      );
      setSelectedIndex(String(Math.max(firstAvailableIndex, 0)));
      setError(null);
    } catch (parseError) {
      setError(
        parseError instanceof Error
          ? parseError.message
          : "The configuration could not be imported.",
      );
    }
  };

  const handleImport = () => {
    if (!selectedCandidate) return;
    onImport(selectedCandidate.values);
    handleOpenChange(false);
  };

  const reset = () => {
    setJson("");
    setCandidates([]);
    setSelectedIndex("0");
    setError(null);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileJson className="h-5 w-5" />
            Import MCP configuration
          </DialogTitle>
          <DialogDescription>
            Paste a client config, an Official MCP Registry server.json, or a
            catalog manifest. Review the populated fields before saving.
          </DialogDescription>
        </DialogHeader>

        {candidates.length === 0 ? (
          <div className="space-y-2">
            <Label htmlFor="mcp-config-json">Configuration JSON</Label>
            <Textarea
              id="mcp-config-json"
              value={json}
              onChange={(event) => {
                setJson(event.target.value);
                setError(null);
              }}
              placeholder={`{
  "mcpServers": {
    "example": {
      "command": "npx",
      "args": ["-y", "example-mcp"]
    }
  }
}`}
              className="min-h-72 font-mono text-xs"
              spellCheck={false}
            />
            {error ? <p className="text-destructive text-sm">{error}</p> : null}
          </div>
        ) : (
          <div className="space-y-4">
            {candidates.length > 1 ? (
              <div className="space-y-2">
                <Label htmlFor="mcp-import-server">Server to import</Label>
                <Select value={selectedIndex} onValueChange={setSelectedIndex}>
                  <SelectTrigger id="mcp-import-server">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {candidates.map((candidate, index) => (
                      <SelectItem
                        key={[
                          candidate.source,
                          candidate.label,
                          candidate.values.serverType,
                          candidate.values.serverUrl,
                          candidate.values.localConfig?.command,
                          candidate.values.localConfig?.dockerImage,
                        ].join("-")}
                        value={String(index)}
                        disabled={
                          !localMcpEnabled &&
                          candidate.values.serverType === "local"
                        }
                      >
                        {candidate.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}

            {selectedCandidate ? (
              <div className="rounded-md border p-4">
                <p className="font-medium">{selectedCandidate.values.name}</p>
                <p className="text-muted-foreground text-sm">
                  {selectedCandidate.values.serverType === "remote"
                    ? selectedCandidate.values.serverUrl
                    : [
                        selectedCandidate.values.localConfig?.command,
                        selectedCandidate.values.localConfig?.dockerImage,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                </p>
              </div>
            ) : null}

            {selectedCandidate?.warnings.map((warning) => (
              <Alert key={warning}>
                <AlertTriangle className="h-4 w-4" />
                <AlertTitle>Credential removed from pasted JSON</AlertTitle>
                <AlertDescription>{warning}</AlertDescription>
              </Alert>
            ))}

            {localImportUnavailable ? (
              <Alert>
                <AlertTriangle className="h-4 w-4" />
                <AlertTitle>Self-hosted import unavailable</AlertTitle>
                <AlertDescription>
                  {LOCAL_MCP_DISABLED_MESSAGE}
                </AlertDescription>
              </Alert>
            ) : null}
          </div>
        )}

        <DialogFooter>
          {candidates.length > 0 ? (
            <Button type="button" variant="outline" onClick={reset}>
              Back
            </Button>
          ) : null}
          <Button
            type="button"
            onClick={candidates.length > 0 ? handleImport : handleParse}
            disabled={
              localImportUnavailable ||
              (candidates.length === 0 && json.trim().length === 0)
            }
          >
            {candidates.length > 0 ? "Use configuration" : "Review import"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
