import { connect } from "cloudflare:sockets";

export default {
  async fetch(request) {
    const upgradeHeader = request.headers.get("Upgrade");
    if (!upgradeHeader || upgradeHeader !== "websocket") {
      return new Response("Not found", { status: 404 });
    } else {
      return await OverWSHandler(request);
    }
  },
};

async function OverWSHandler(request) {
  const url = new URL(request.url);
  const proxyIP = url.searchParams.get("ip") || "";
  const webSocketPair = new WebSocketPair();
  const [client, webSocket] = Object.values(webSocketPair);

  webSocket.accept();
  webSocket.binaryType = "arraybuffer";

  let tcpWriter = null;
  const readableWebSocketStream = makeReadableWebSocketStream(webSocket);

  readableWebSocketStream
    .pipeTo(
      new WritableStream({
        async write(chunk) {
          if (tcpWriter) {
            await tcpWriter.write(chunk);
            return;
          }

          const { hasError, Version, portRemote, addressRemote, rawDataIndex } =
            processHeader(chunk);
          if (hasError) {
            return;
          }

          const ResponseHeader = new Uint8Array([Version[0], 0]);
          const rawClientData = chunk.slice(rawDataIndex);
          tcpWriter = await handleTCPOutBound(
            proxyIP,
            addressRemote,
            portRemote,
            rawClientData,
            webSocket,
            ResponseHeader,
          );
        },
      }),
    )
    .catch((error) => {
      console.error("readableWebSocketStream pipeTo error", error);
    });

  return new Response(null, {
    status: 101,
    webSocket: client,
  });
}

function makeReadableWebSocketStream(webSocket) {
  return new ReadableStream({
    start(controller) {
      webSocket.addEventListener("message", (event) => {
        controller.enqueue(event.data);
      });
    },
  });
}

async function handleTCPOutBound(
  proxyIP,
  addressRemote,
  portRemote,
  rawClientData,
  webSocket,
  ResponseHeader,
) {
  let tcpSocket;
  try {
    tcpSocket = connect({
      hostname: addressRemote,
      port: portRemote,
    });
    await tcpSocket.opened;
  } catch {
    const [proxyIPAddress, proxyIPPort] = proxyIP.split(":");
    tcpSocket = connect({
      hostname: proxyIPAddress,
      port: proxyIPPort || portRemote,
    });
    await tcpSocket.opened;
  }

  const writer = tcpSocket.writable.getWriter();
  if (rawClientData?.byteLength > 0) {
    await writer.write(rawClientData);
  }

  webSocket.send(ResponseHeader);
  remoteSocketToWS(tcpSocket, webSocket);

  return writer;
}

function processHeader(Buffer) {
  const version = new Uint8Array(Buffer.slice(0, 1));
  const optLength = new Uint8Array(Buffer.slice(17, 18))[0];

  const portIndex = 18 + optLength + 1;
  const portBuffer = Buffer.slice(portIndex, portIndex + 2);
  const portRemote = new DataView(portBuffer).getUint16(0);

  let addressIndex = portIndex + 2;
  const addressBuffer = new Uint8Array(
    Buffer.slice(addressIndex, addressIndex + 1),
  );

  const addressType = addressBuffer[0];
  let addressLength = 0;
  let addressValueIndex = addressIndex + 1;
  let addressValue = "";
  switch (addressType) {
    case 1:
      addressLength = 4;
      addressValue = new Uint8Array(
        Buffer.slice(addressValueIndex, addressValueIndex + addressLength),
      ).join(".");
      break;
    case 2:
      addressLength = new Uint8Array(
        Buffer.slice(addressValueIndex, addressValueIndex + 1),
      )[0];
      addressValueIndex += 1;
      addressValue = new TextDecoder().decode(
        Buffer.slice(addressValueIndex, addressValueIndex + addressLength),
      );
      break;
    case 3:
      addressLength = 16;
      const dataView = new DataView(
        Buffer.slice(addressValueIndex, addressValueIndex + addressLength),
      );
      const ipv6 = [];
      for (let i = 0; i < 8; i++) {
        ipv6.push(
          dataView
            .getUint16(i * 2)
            .toString(16)
            .padStart(4, "0"),
        );
      }
      addressValue = ipv6.join(":");
      break;
    default:
      return {
        hasError: true,
      };
  }

  return {
    hasError: false,
    addressRemote: addressValue,
    addressType,
    portRemote,
    rawDataIndex: addressValueIndex + addressLength,
    Version: version,
  };
}

async function remoteSocketToWS(remoteSocket, webSocket) {
  const reader = remoteSocket.readable.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      webSocket.send(value);
    }
  } finally {
    reader.releaseLock();
  }
}
