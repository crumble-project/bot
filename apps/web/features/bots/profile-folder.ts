export type ProfileFolder = { files: Array<{ path: string; content: string }> };

type FolderFile = Pick<File, "webkitRelativePath" | "name" | "size" | "text">;

export async function readProfileFolder(
  selection: Iterable<FolderFile>,
): Promise<ProfileFolder> {
  const files = Array.from(selection).filter(
    (file) => file.name !== ".DS_Store",
  );
  if (files.length === 0) {
    throw new Error("Choose an extracted profile folder.");
  }
  if (files.length > 512) {
    throw new Error("Profile folders can contain at most 512 files.");
  }
  if (files.reduce((total, file) => total + file.size, 0) > 8 * 1024 * 1024) {
    throw new Error("Profile folders can contain at most 8 MiB of files.");
  }
  const paths = files.map((file) => {
    const slash = file.webkitRelativePath.indexOf("/");
    if (slash < 1) {
      throw new Error("Choose a folder, not individual files.");
    }
    return { file, path: file.webkitRelativePath.slice(slash + 1) };
  });
  return {
    files: await Promise.all(
      paths.map(async ({ file, path }) => ({
        path,
        content: await file.text(),
      })),
    ),
  };
}
