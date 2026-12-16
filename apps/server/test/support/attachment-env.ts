import { join } from "node:path";
import { err } from "../../src/workspaces/workspace-env";
import type { FileError } from "../../src/workspaces/workspace-env";
import { NodeWorkspaceEnv } from "./node-workspace-env";

export function attachmentEnv(
  directory: string,
  appendError?: () => FileError | undefined,
) {
  const remap = (path: string) =>
    path === "/workspace" || path.startsWith("/workspace/")
      ? join(directory, path.slice("/workspace".length))
      : path;
  return new (class extends NodeWorkspaceEnv {
    override canonicalPath(
      ...[path, context]: Parameters<NodeWorkspaceEnv["canonicalPath"]>
    ) {
      return super.canonicalPath(remap(path), context);
    }
    override fileInfo(
      ...[path, context]: Parameters<NodeWorkspaceEnv["fileInfo"]>
    ) {
      return super.fileInfo(remap(path), context);
    }
    override createDir(
      ...[path, options, context]: Parameters<NodeWorkspaceEnv["createDir"]>
    ) {
      return super.createDir(remap(path), options, context);
    }
    override writeFile(
      ...[path, data, context]: Parameters<NodeWorkspaceEnv["writeFile"]>
    ) {
      return super.writeFile(remap(path), data, context);
    }
    override async appendFile(
      ...[path, data, context]: Parameters<NodeWorkspaceEnv["appendFile"]>
    ) {
      const error = appendError?.();
      if (error) {
        return err<void, FileError>(error);
      }
      return super.appendFile(remap(path), data, context);
    }
  })({ cwd: directory });
}
