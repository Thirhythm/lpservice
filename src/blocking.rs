/// Runs blocking work on Tokio's blocking pool so SQLite, scrypt, file hashing
/// and file IO never stall the async worker threads.
pub async fn run<T, F>(work: F) -> T
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(work)
        .await
        .expect("blocking task panicked")
}
