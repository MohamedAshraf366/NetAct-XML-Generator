//! HTTP API integration test: drives the real router over a loopback socket
//! with raw HTTP/1.1 requests (no extra test dependencies).

use netact_engine::config::EngineConfig;
use netact_engine::jobs::JobManager;
use netact_engine::server;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

const TOKEN: &str = "test-token-0123456789abcdef0123456789ab";

fn http_request(
    port: u16,
    method: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> (u16, HashMap<String, String>, Vec<u8>) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Length: {}\r\n",
        body.len()
    );
    for (name, value) in extra_headers {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    request.push_str("\r\n");
    stream.write_all(request.as_bytes()).expect("write headers");
    stream.write_all(body).expect("write body");
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).expect("read response");

    let text = String::from_utf8_lossy(&raw).into_owned();
    let split = text.find("\r\n\r\n").expect("header/body split");
    let (head, body_part) = text.split_at(split);
    let mut lines = head.lines();
    let status_line = lines.next().unwrap_or("");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_lowercase(), value.trim().to_string());
        }
    }
    let mut body_bytes = body_part[4..].as_bytes().to_vec();
    if headers.get("transfer-encoding").is_some_and(|v| v.contains("chunked")) {
        body_bytes = decode_chunked(&body_bytes);
    }
    (status, headers, body_bytes)
}

fn decode_chunked(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < data.len() {
        let line_end = match data[pos..].windows(2).position(|w| w == b"\r\n") {
            Some(rel) => pos + rel,
            None => break,
        };
        let size_str = String::from_utf8_lossy(&data[pos..line_end]).trim().to_string();
        let size = usize::from_str_radix(&size_str, 16).unwrap_or(0);
        pos = line_end + 2;
        if size == 0 {
            break;
        }
        let end = (pos + size).min(data.len());
        out.extend_from_slice(&data[pos..end]);
        pos = end + 2; // skip trailing CRLF
    }
    out
}

fn extract_job_id(body: &[u8]) -> String {
    let text = String::from_utf8_lossy(body).into_owned();
    let marker = "\"id\":\"";
    let start = text.find(marker).expect("job id field") + marker.len();
    text[start..start + 16].to_string()
}

async fn poll_done(port: u16, id: &str) -> Vec<u8> {
    for _ in 0..200 {
        let (status, _, body) = http_request(
            port,
            "GET",
            &format!("/jobs/{id}"),
            &[("x-netact-engine-token", TOKEN)],
            b"",
        );
        assert_eq!(status, 200);
        let text = String::from_utf8_lossy(&body).into_owned();
        if text.contains("\"state\":\"done\"") {
            return body;
        }
        if text.contains("\"state\":\"failed\"") {
            panic!("job failed: {text}");
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("job {id} did not finish in time");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_api_end_to_end() {
    let unique = format!(
        "netact-engine-test-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0)
    );
    let tmp = std::env::temp_dir().join(unique);
    let data_dir = tmp.join("data");
    std::fs::create_dir_all(&data_dir).expect("test dirs");
    let xml_path: PathBuf = tmp.join("export.xml");
    std::fs::write(
        &xml_path,
        concat!(
            r#"<managedObject version="v1" distName="PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-1"><p name="angle">3</p><p name="pMax">9</p></managedObject>"#,
            r#"<managedObject version="v1" distName="PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-2"><p name="angle">4</p></managedObject>"#,
        ),
    )
    .expect("write xml fixture");

    let cfg = Arc::new(EngineConfig::test_config(data_dir, TOKEN, vec![tmp.clone()]));
    std::fs::create_dir_all(cfg.jobs_dir()).expect("jobs dir");
    let jobs = Arc::new(JobManager::new(cfg.clone()));
    let app = server::router(cfg.clone(), jobs);
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let server_handle = tokio::spawn(server::serve_on_listener(app, listener));

    let (status, _, body) = http_request(port, "GET", "/health", &[], b"");
    assert_eq!(status, 200);
    assert!(String::from_utf8_lossy(&body).contains("netact-local-engine"), "health body");

    let (status, _, _) = http_request(port, "GET", "/jobs/0123456789abcdef", &[], b"");
    assert_eq!(status, 401, "job endpoints require the pairing token");

    // fill is honestly unsupported in this build.
    let fill_body = format!(
        "{{\"operation\":\"fill\",\"inputPath\":\"{}\"}}",
        xml_path.to_string_lossy().replace('\\', "\\\\")
    );
    let (status, _, body) = http_request(
        port,
        "POST",
        "/jobs",
        &[("x-netact-engine-token", TOKEN), ("content-type", "application/json")],
        fill_body.as_bytes(),
    );
    assert_eq!(status, 422, "fill must be reported unsupported, got {}: {}", status, String::from_utf8_lossy(&body));

    // Path-mode scan job.
    let dn = "PLMN-PLMN/MRBTS-1/LNBTS-1/LNCEL-1";
    let create_body = format!(
        "{{\"operation\":\"scan\",\"inputPath\":\"{}\",\"distNames\":[\"{dn}\"],\"params\":[\"angle\"]}}",
        xml_path.to_string_lossy().replace('\\', "\\\\")
    );
    let (status, _, body) = http_request(
        port,
        "POST",
        "/jobs",
        &[("x-netact-engine-token", TOKEN), ("content-type", "application/json")],
        create_body.as_bytes(),
    );
    assert_eq!(status, 202, "create accepted: {}", String::from_utf8_lossy(&body));
    let job_id = extract_job_id(&body);
    let done_body = poll_done(port, &job_id).await;
    let done_text = String::from_utf8_lossy(&done_body).into_owned();
    assert!(done_text.contains("\"scanned\":2"), "scanned counts both tags: {done_text}");
    assert!(done_text.contains("\"matchedObjects\":1"), "only wanted object kept: {done_text}");

    let (status, _, result_body) = http_request(
        port,
        "GET",
        &format!("/jobs/{job_id}/result"),
        &[("x-netact-engine-token", TOKEN)],
        b"",
    );
    assert_eq!(status, 200);
    let result_text = String::from_utf8_lossy(&result_body).into_owned();
    assert!(result_text.contains("\"angle\":\"3\""), "selected param kept: {result_text}");
    assert!(!result_text.contains("pMax"), "unselected param filtered: {result_text}");

    // Multipart upload job (the browser file-handoff path).
    let boundary = "----netacttestboundary1234";
    let upload_xml = r#"<managedObject version="v2" distName="PLMN-PLMN/MRBTS-7/LNBTS-7/LNCEL-9"><p name="angle">7</p></managedObject>"#;
    let mut multipart = Vec::new();
    multipart.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"operation\"\r\n\r\nscan\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"export.xml\"\r\nContent-Type: application/xml\r\n\r\n"
        )
        .as_bytes(),
    );
    multipart.extend_from_slice(upload_xml.as_bytes());
    multipart.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    let (status, _, body) = http_request(
        port,
        "POST",
        "/jobs",
        &[
            ("x-netact-engine-token", TOKEN),
            ("content-type", &format!("multipart/form-data; boundary={boundary}")),
        ],
        &multipart,
    );
    assert_eq!(status, 202, "multipart create accepted: {}", String::from_utf8_lossy(&body));
    let upload_job_id = extract_job_id(&body);
    poll_done(port, &upload_job_id).await;
    let (status, _, result_body) = http_request(
        port,
        "GET",
        &format!("/jobs/{upload_job_id}/result"),
        &[("x-netact-engine-token", TOKEN)],
        b"",
    );
    assert_eq!(status, 200);
    assert!(
        String::from_utf8_lossy(&result_body).contains("LNCEL-9"),
        "uploaded file was scanned"
    );

    // Delete finished job, then it is gone.
    let (status, _, _) = http_request(
        port,
        "DELETE",
        &format!("/jobs/{job_id}"),
        &[("x-netact-engine-token", TOKEN)],
        b"",
    );
    assert_eq!(status, 200);
    let (status, _, _) = http_request(
        port,
        "GET",
        &format!("/jobs/{job_id}"),
        &[("x-netact-engine-token", TOKEN)],
        b"",
    );
    assert_eq!(status, 404);

    server_handle.abort();
    let _ = std::fs::remove_dir_all(&tmp);
}
