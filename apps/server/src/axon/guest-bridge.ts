import net from "node:net";

const [socketPath, token] = process.argv.slice(2);
const socket = net.connect(socketPath ?? "");

socket.on("connect", () => {
  socket.write(`${token ?? ""}\n`);
  process.stdin.pipe(socket);
  socket.on("data", (data: Buffer) => {
    if (!process.stdout.write(data)) {
      socket.pause();
      process.stdout.once("drain", () => socket.resume());
    }
  });
});

socket.on("close", () => process.stdout.write("", () => process.exit(0)));

socket.on("error", () => process.exit(1));
