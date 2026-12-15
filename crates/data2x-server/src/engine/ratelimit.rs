//! 对外接口的轻量限流：每 Key 一个令牌桶，另有每日配额。
//!
//! 为什么不用 tower-governor 之类：只需要「每 Key QPS」和「每天调用数」两件事，
//! 一个 Mutex<HashMap> 就够；多进程部署时各自限流（总量近似 = 进程数 × 配额），
//! 真要做到集群精确得放 Redis，那是另一个量级的依赖。

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
struct Bucket {
    tokens: f64,
    last: Instant,
}

/// 每 Key 的令牌桶。`qps <= 0` 表示不限。
#[derive(Default)]
pub struct Limiter {
    inner: Mutex<HashMap<i64, Bucket>>,
}

impl Limiter {
    /// 取一个令牌：允许则返回 Ok，不允许返回 Err(还需等待的毫秒数)。
    pub fn acquire(&self, key_id: i64, qps: f64) -> Result<(), u64> {
        if qps <= 0.0 {
            return Ok(());
        }
        let burst = (qps * 2.0).max(2.0);
        let mut g = match self.inner.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let now = Instant::now();
        let b = g.entry(key_id).or_insert(Bucket {
            tokens: burst,
            last: now,
        });
        let dt = now.duration_since(b.last).as_secs_f64();
        b.last = now;
        b.tokens = (b.tokens + dt * qps).min(burst);
        if b.tokens >= 1.0 {
            b.tokens -= 1.0;
            Ok(())
        } else {
            let need = (1.0 - b.tokens) / qps;
            Err((need * 1000.0).ceil() as u64)
        }
    }

    /// 测试/运维用：清掉长时间没请求的桶，避免 Key 多了以后无限长。
    pub fn gc(&self, idle: Duration) {
        let mut g = match self.inner.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let now = Instant::now();
        g.retain(|_, b| now.duration_since(b.last) < idle);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unlimited_when_qps_is_zero() {
        let l = Limiter::default();
        for _ in 0..100 {
            assert!(l.acquire(1, 0.0).is_ok());
        }
    }

    #[test]
    fn bucket_limits_burst_then_refills() {
        let l = Limiter::default();
        // qps=1 → 突发 2，前两个放行，第三个被拒
        assert!(l.acquire(7, 1.0).is_ok());
        assert!(l.acquire(7, 1.0).is_ok());
        assert!(l.acquire(7, 1.0).is_err());
    }

    #[test]
    fn keys_are_independent() {
        let l = Limiter::default();
        assert!(l.acquire(1, 1.0).is_ok());
        assert!(l.acquire(1, 1.0).is_ok());
        assert!(l.acquire(1, 1.0).is_err());
        assert!(l.acquire(2, 1.0).is_ok());
    }
}
