//! Test adapter for the Connect local host and Frames dispatcher. Used
//! with stock Core and with the embedded Blood planner.
//! One trusted SDK connection per process. No listener or daemon.
use mdbn_local_host::{FolderOptions, open_folder};
use mdbn_replica::{api::SessionAuth, frames::Frames};
use mdbn_wire::{cbor, client::ClientFrame, schema::Wire};
use std::io::{self, Read, Write};
use std::path::Path;
use std::time::Instant;

fn write_frame(output: &mut impl Write, bytes: &[u8]) -> io::Result<()> {
    output.write_all(&u32::try_from(bytes.len()).unwrap().to_be_bytes())?;
    output.write_all(bytes)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    // Require both --apply and a separate temporary state directory.
    if args.len() != 7
        || args[..3] != ["serve", "--stdio", "-C"]
        || args[4..6] != ["--apply", "--state-dir"]
    {
        return Err("expected serve --stdio -C DIR --apply --state-dir DIR".into());
    }
    let options = FolderOptions {
        state_dir: Some(args[6].clone().into()),
        desktop: true,
        timezone: Some("UTC".into()),
        take_over: false,
        client: ("blood-comparison".into(), "1".into()),
    };
    let mut host = open_folder(Path::new(&args[3]), &options).map_err(|e| format!("{e:?}"))?;
    let mut frames = Frames::new();
    let mut session = None;
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let start = Instant::now();
    loop {
        let mut header = [0; 4];
        if input.read(&mut header[..1])? == 0 {
            break;
        }
        input.read_exact(&mut header[1..])?;
        let size = u32::from_be_bytes(header) as usize;
        if !(1..=32 * 1024 * 1024).contains(&size) {
            return Err("invalid request size".into());
        }
        let mut bytes = vec![0; size];
        input.read_exact(&mut bytes)?;
        let local = &mut host.replica;
        let now = i64::try_from(start.elapsed().as_millis())?;
        frames.tick(local.replica(), now);
        if let Some(id) = session {
            // The fixture writes ordinary files between requests. Treat
            // get_status as the explicit scan barrier on both hosts.
            if let Ok(c) = cbor::decode(&bytes)
                && let Ok(ClientFrame::Request(req)) = ClientFrame::from_cbor(&c)
                && req.method == "get_status"
            {
                local.rescan()?;
                frames.pump(local.replica());
            }
            frames.on_frame(local.replica(), id, &bytes);
        } else {
            let result = frames.hello(local.replica(), SessionAuth::Host, &bytes);
            write_frame(&mut output, &result.response)?;
            session = result.session;
        }
        local.tick();
        frames.pump(local.replica());
        for (id, reply) in frames.take_outgoing() {
            if Some(id) == session {
                write_frame(&mut output, &reply)?;
            }
        }
        output.flush()?;
        if session.is_none()
            || frames
                .take_closed()
                .into_iter()
                .any(|id| Some(id) == session)
        {
            break;
        }
    }
    if let Some(id) = session {
        frames.close(host.replica.replica(), id);
    }
    Ok(())
}
