use axum::serve::Listener;
use std::{io, net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr}, time::Duration};
use tokio::{io::AsyncReadExt, net::{TcpListener, TcpStream}, task::JoinSet};

const SIGNATURE: &[u8; 12] = b"\r\n\r\n\0\r\nQUIT\n";
const MAX_PENDING_HEADERS: usize = 64;

/// Only the dedicated loopback port accepts addresses supplied by frpc.
pub struct FrpListener {
    socket: TcpListener,
    pending: JoinSet<io::Result<(TcpStream, SocketAddr)>>,
}

impl FrpListener {
    pub async fn bind(port: u16) -> io::Result<Self> {
        Ok(Self {
            socket: TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?,
            pending: JoinSet::new(),
        })
    }
}

impl Listener for FrpListener {
    type Io = TcpStream;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (TcpStream, SocketAddr) {
        loop {
            tokio::select! {
                result = self.pending.join_next(), if !self.pending.is_empty() => {
                    if let Some(Ok(Ok(connection))) = result { return connection; }
                }
                accepted = self.socket.accept(), if self.pending.len() < MAX_PENDING_HEADERS => {
                    match accepted {
                        Ok((mut stream, _)) => {
                            self.pending.spawn(async move {
                                let peer = tokio::time::timeout(Duration::from_secs(3), read_source(&mut stream))
                                    .await.map_err(|_| io::ErrorKind::TimedOut)??;
                                Ok((stream, peer))
                            });
                        }
                        Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                    }
                }
            }
        }
    }

    fn local_addr(&self) -> io::Result<SocketAddr> { self.socket.local_addr() }
}

async fn read_source(stream: &mut TcpStream) -> io::Result<SocketAddr> {
    fn invalid() -> io::Error {
        io::Error::new(io::ErrorKind::InvalidData, "Expected a Proxy Protocol v2 TCP address")
    }
    let mut header = [0; 16];
    stream.read_exact(&mut header).await?;
    if &header[..12] != SIGNATURE || header[12] != 0x21 { return Err(invalid()); }
    let address_len = match header[13] {
        0x11 => 12,
        0x21 => 36,
        _ => return Err(invalid()),
    };
    let length = usize::from(u16::from_be_bytes([header[14], header[15]]));
    if length < address_len { return Err(invalid()); }
    let mut address = [0u8; 36];
    stream.read_exact(&mut address[..address_len]).await?;
    let ip = if address_len == 12 {
        IpAddr::V4(Ipv4Addr::new(address[0], address[1], address[2], address[3]))
    } else {
        let mut source = [0; 16];
        source.copy_from_slice(&address[..16]);
        IpAddr::V6(Ipv6Addr::from(source))
    };
    let port_offset = address_len - 4;
    let port = u16::from_be_bytes([address[port_offset], address[port_offset + 1]]);
    // Consume optional metadata before passing the stream to HTTP.
    let remaining = length - address_len;
    if remaining != 0 {
        let mut metadata = stream.take(remaining as u64);
        if tokio::io::copy(&mut metadata, &mut tokio::io::sink()).await? != remaining as u64 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
    }
    Ok(SocketAddr::new(ip.to_canonical(), port))
}
