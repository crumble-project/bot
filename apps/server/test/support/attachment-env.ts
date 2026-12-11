import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { err } from "@earendil-works/pi-durable/env";
import type { FileError } from "@earendil-works/pi-durable/env";

export function attachmentEnv(
  directory: string,
  appendError?: () => FileError | undefined,
) {
  const remap = (path: string) =>
    path === "/workspace" || path.startsWith("/workspace/")
      ? join(directory, path.slice("/workspace".length))
      : path;
  return new (class extends NodeExecutionEnv {
    override canonicalPath(
      ...[path, context]: Parameters<NodeExecutionEnv["canonicalPath"]>
    ) {
      return super.canonicalPath(remap(path), context);
    }
    override fileInfo(
      ...[path, context]: Parameters<NodeExecutionEnv["fileInfo"]>
    ) {
      return super.fileInfo(remap(path), context);
    }
    override createDir(
      ...[path, options, context]: Parameters<NodeExecutionEnv["createDir"]>
    ) {
      return super.createDir(remap(path), options, context);
    }
    override writeFile(
      ...[path, data, context]: Parameters<NodeExecutionEnv["writeFile"]>
    ) {
      return super.writeFile(remap(path), data, context);
    }
    override async appendFile(
      ...[path, data, context]: Parameters<NodeExecutionEnv["appendFile"]>
    ) {
      const error = appendError?.();
      if (error) {
        return err<void, FileError>(error);
      }
      return super.appendFile(remap(path), data, context);
    }
  })({ cwd: directory });
}
