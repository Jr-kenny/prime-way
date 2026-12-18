// PrimeWayLive frontend API, served by the existing Prime Way backend.
//
// The new frontend is a static site on Pxxl (primewaylive). It calls
// same-origin /api/... paths, Pxxl's edge proxies them here, and this
// service answers them with the Relay key that already lives in this
// service's environment. No second backend, no second copy of the key.
//
// These routes are additive: the mobile app and old web routes in
// server.js (/quote, /status, /chains, /currencies, /requests) are
// untouched. Shapes here match what the PrimewayVi frontend expects:
// raw Relay quote/status payloads, mapped chain/token configs, and
// Relay prices, CoinGecko only for token market stats and chart.

const COINGECKO_API_BASE = (
  process.env.COINGECKO_API_BASE || "https://api.coingecko.com/api/v3"
).replace(/\/+$/, "");

const COINGECKO_IDS = {
  ETH: "ethereum",
  WETH: "weth",
  USDC: "usd-coin",
  USDT: "tether",
  DAI: "dai",
  WBTC: "wrapped-bitcoin",
  ARB: "arbitrum",
  OP: "optimism",
  POL: "polygon-ecosystem-token",
  AVAX: "avalanche-2",
  LINK: "chainlink",
  BNB: "binancecoin",
  SOL: "solana",
};

// Display prices come from Relay's token price endpoint, one
// representative token per symbol. No hardcoded prices, no fallback
// numbers: if Relay has not answered, there is no price.
const RELAY_PRICE_TOKENS = {
  ETH: { chainId: 1, address: "0x0000000000000000000000000000000000000000" },
  WETH: { chainId: 1, address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" },
  USDC: { chainId: 8453, address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" },
  USDT: { chainId: 1, address: "0xdac17f958d2ee523a2206206994597c13d831ec7" },
  DAI: { chainId: 1, address: "0x6b175474e89094c44da98b954eedeac495271d0f" },
  WBTC: { chainId: 1, address: "0x2260fac5e5542a773aa44fbcfeDf7c193bc2c599" },
  ARB: { chainId: 42161, address: "0x912ce59144191c1204e64559fe8253a0e49e6548" },
  OP: { chainId: 10, address: "0x4200000000000000000000000000000000000042" },
  POL: { chainId: 137, address: "0x0000000000000000000000000000000000000000" },
  AVAX: { chainId: 43114, address: "0x0000000000000000000000000000000000000000" },
  LINK: { chainId: 1, address: "0x514910771af9ca656af840dff83e8264ecf986ca" },
  BNB: { chainId: 56, address: "0x0000000000000000000000000000000000000000" },
  SOL: { chainId: 792703809, address: "11111111111111111111111111111111" },
};

const COINGECKO_CHAIN_SLUGS = {
  1: "ethereum",
  42161: "arbitrum-one",
  8453: "base",
  10: "optimism",
  137: "polygon-pos",
  56: "binance-smart-chain",
  43114: "avalanche",
  324: "zksync",
  59144: "linea",
  534352: "scroll",
};

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const EVM_LEGACY_NATIVE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

function sanitizeHttpUrl(url) {
  if (!url || typeof url !== "string") return undefined;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function normalizeCurrencyAddress(address, vmType = "evm") {
  const trimmed = String(address).trim();
  if (
    (vmType === "evm" || vmType === "hypevm" || vmType === "atlasvm") &&
    trimmed.toLowerCase() === EVM_LEGACY_NATIVE
  ) {
    return ZERO_ADDRESS;
  }
  return trimmed;
}

const CHAIN_ACCENT_COLORS = [
  "#4F6DF5",
  "#28A0F0",
  "#0052FF",
  "#8247E5",
  "#E84142",
  "#14B8A6",
  "#F59E0B",
  "#EC4899",
  "#0EA5E9",
  "#6366F1",
];

function accentHexForChainId(chainId) {
  const known = {
    1: "#4F6DF5",
    10: "#FF0420",
    56: "#F0B90B",
    137: "#8247E5",
    324: "#4E529A",
    8453: "#0052FF",
    42161: "#28A0F0",
    43114: "#E84142",
    59144: "#121212",
    534352: "#E5B467",
    792703809: "#14F195",
  };
  return (
    known[chainId] ??
    CHAIN_ACCENT_COLORS[Math.abs(chainId) % CHAIN_ACCENT_COLORS.length]
  );
}

function mapCurrencyToToken(raw, chainIdFallback, vmTypeFallback = "evm") {
  if (!raw || !raw.symbol || !raw.address) return null;
  const chainId = Number(raw.chainId ?? chainIdFallback);
  if (!Number.isFinite(chainId) || chainId <= 0) return null;
  const vmType = raw.vmType ?? vmTypeFallback;
  const address = normalizeCurrencyAddress(raw.address, vmType);
  const symbol = String(raw.symbol).trim();
  const upper = symbol.toUpperCase();
  const decimals =
    typeof raw.decimals === "number" && Number.isFinite(raw.decimals)
      ? raw.decimals
      : 18;
  const isNative =
    address === ZERO_ADDRESS ||
    address === "11111111111111111111111111111111" ||
    address === "0x00000000000000000000000000000000";
  return {
    id: `${chainId}-${symbol}-${address.slice(0, 8).toLowerCase()}`,
    symbol,
    name: (typeof raw.name === "string" && raw.name.trim()) || symbol,
    chainId,
    address,
    decimals,
    isNative,
    priceKey: upper,
    dailyChangePct: 0,
    logoURI: sanitizeHttpUrl(raw.metadata?.logoURI),
    verified: raw.metadata?.verified,
    vmType,
  };
}

function mapChainToNetwork(raw) {
  if (!raw || typeof raw.id !== "number" || !Number.isFinite(raw.id)) {
    return null;
  }
  if (raw.disabled || raw.depositEnabled === false) return null;
  const displayName = (raw.displayName || raw.name || `Chain ${raw.id}`).trim();
  const vmType = raw.vmType || "evm";
  const nativeSymbol = raw.currency?.symbol?.trim() || "ETH";
  const explorerUrl = sanitizeHttpUrl(raw.explorerUrl) ?? "https://etherscan.io";
  const rawTokens = [];
  if (raw.currency?.symbol && raw.currency?.address) rawTokens.push(raw.currency);
  if (Array.isArray(raw.featuredTokens)) rawTokens.push(...raw.featuredTokens);
  if (Array.isArray(raw.solverCurrencies)) rawTokens.push(...raw.solverCurrencies);
  const featuredTokens = [];
  const seen = new Set();
  for (const item of rawTokens) {
    const mapped = mapCurrencyToToken(item, raw.id, vmType);
    if (!mapped) continue;
    const key = mapped.address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    featuredTokens.push(mapped);
  }
  const shortName = displayName
    .replace(" One", "")
    .replace(" Mainnet", "")
    .replace(" C-Chain", "")
    .replace(" Smart Chain", "");
  return {
    chainId: raw.id,
    name: displayName,
    shortName: shortName.length > 18 ? displayName.slice(0, 18) : shortName,
    nativeSymbol,
    explorerUrl,
    explorerName: raw.explorerName?.trim() || `${shortName} Explorer`,
    explorerTxPath: raw.explorerPaths?.transaction,
    avgBlockSeconds: raw.id === 1 ? 12 : 2,
    baseGasUsd: raw.id === 1 ? 1.5 : 0.05,
    accentHex: accentHexForChainId(raw.id),
    rpcLabel: `Relay · ${vmType.toUpperCase()}`,
    rpcUrl: sanitizeHttpUrl(raw.httpRpcUrl),
    nativeDecimals:
      typeof raw.currency?.decimals === "number" ? raw.currency.decimals : 18,
    vmType,
    iconUrl: sanitizeHttpUrl(raw.iconUrl),
    depositEnabled: true,
    featuredTokens,
  };
}

function createPrimewayLiveApi({ sendJson, readBody, getChains, relayApiBase }) {
  let cachedPrices = { prices: {}, source: "relay", updatedAt: 0 };
  const tokenDataCache = new Map();

  function relayHeaders() {
    const headers = {
      accept: "application/json",
      "content-type": "application/json",
    };
    const apiKey = process.env.RELAY_API_KEY?.trim();
    if (apiKey) headers["x-api-key"] = apiKey;
    return headers;
  }

  async function fetchWithTimeout(url, init, timeoutMs = 7000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  function cachedTokenData(key) {
    const entry = tokenDataCache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt < Date.now()) {
      tokenDataCache.delete(key);
      return undefined;
    }
    return entry.payload;
  }

  function cacheTokenData(key, payload, ttlMs) {
    tokenDataCache.set(key, { expiresAt: Date.now() + ttlMs, payload });
  }

  async function handlePrices(req, res) {
    if (
      Date.now() - cachedPrices.updatedAt < 45_000 &&
      Object.keys(cachedPrices.prices).length > 0
    ) {
      sendJson(res, 200, cachedPrices);
      return;
    }
    const entries = await Promise.allSettled(
      Object.entries(RELAY_PRICE_TOKENS).map(async ([symbol, token]) => {
        const upstream = await fetchWithTimeout(
          `${relayApiBase}/currencies/token/price/v2?address=${token.address}&chainId=${token.chainId}`,
          { headers: relayHeaders() },
          5000
        );
        if (!upstream.ok) throw new Error(`Relay price ${symbol}`);
        const data = await upstream.json();
        const price = Number(data.price);
        if (!Number.isFinite(price) || price <= 0) {
          throw new Error(`Relay price ${symbol} invalid`);
        }
        return [symbol, price];
      })
    );
    const nextPrices = { ...cachedPrices.prices };
    for (const entry of entries) {
      if (entry.status === "fulfilled") {
        nextPrices[entry.value[0]] = entry.value[1];
      }
    }
    if (Object.keys(nextPrices).length > 0) {
      cachedPrices = {
        prices: nextPrices,
        source: "relay",
        updatedAt: Date.now(),
      };
    }
    sendJson(res, 200, cachedPrices);
  }

  async function handleChains(req, res) {
    const data = await getChains();
    if (!data) {
      sendJson(res, 502, { error: "could not reach Relay" });
      return;
    }
    const priorityOrder = [
      1, 8453, 42161, 10, 137, 56, 792703809, 43114, 324, 59144, 534352,
      130, 143, 146, 1337,
    ];
    const chains = [...data.rawById.values()]
      .map(mapChainToNetwork)
      .filter((item) => item !== null)
      .sort((a, b) => {
        const idxA = priorityOrder.indexOf(a.chainId);
        const idxB = priorityOrder.indexOf(b.chainId);
        if (idxA !== -1 && idxB !== -1) return idxA - idxB;
        if (idxA !== -1) return -1;
        if (idxB !== -1) return 1;
        return a.name.localeCompare(b.name);
      });
    sendJson(res, 200, { chains, source: "live-relay", updatedAt: Date.now() });
  }

  async function handleCurrencies(req, res) {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      sendJson(res, 400, { error: "request body must be valid JSON" });
      return;
    }
    const chainIds = Array.isArray(body?.chainIds)
      ? body.chainIds
          .map((id) => Number(id))
          .filter((id) => Number.isInteger(id) && id > 0)
          .slice(0, 10)
      : [];
    if (chainIds.length === 0) {
      sendJson(res, 400, {
        error: "chainIds must be a non-empty array of positive integers.",
      });
      return;
    }
    const term =
      typeof body.term === "string" ? body.term.trim().slice(0, 64) : undefined;
    const defaultList =
      typeof body.defaultList === "boolean" ? body.defaultList : !term;
    const rawLimit = Number(body.limit ?? 30);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(50, Math.round(rawLimit)))
      : 30;
    try {
      const upstream = await fetchWithTimeout(
        `${relayApiBase}/currencies/v2`,
        {
          method: "POST",
          headers: relayHeaders(),
          body: JSON.stringify({
            chainIds,
            defaultList,
            ...(term ? { term } : {}),
            limit,
            useExternalSearch: Boolean(term && term.length >= 2),
          }),
        },
        7000
      );
      if (!upstream.ok) {
        sendJson(res, upstream.status, {
          error: "Failed to fetch Relay currencies.",
        });
        return;
      }
      const raw = await upstream.json();
      const tokens = Array.isArray(raw)
        ? raw
            .map((item) => mapCurrencyToToken(item, chainIds[0]))
            .filter((t) => t !== null)
        : [];
      sendJson(res, 200, { tokens });
    } catch {
      sendJson(res, 502, { error: "Unable to reach Relay currencies endpoint." });
    }
  }

  async function handleQuote(req, res) {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      sendJson(res, 400, { message: "request body must be valid JSON" });
      return;
    }
    const originChainId = Number(body?.originChainId);
    const destinationChainId = Number(body?.destinationChainId);
    const originCurrency =
      typeof body?.originCurrency === "string"
        ? body.originCurrency.trim().slice(0, 128)
        : "";
    const destinationCurrency =
      typeof body?.destinationCurrency === "string"
        ? body.destinationCurrency.trim().slice(0, 128)
        : "";
    const amount =
      typeof body?.amount === "string"
        ? body.amount.trim()
        : String(body?.amount ?? "");
    const user =
      typeof body?.user === "string" ? body.user.trim().slice(0, 128) : "";
    const recipient =
      typeof body?.recipient === "string"
        ? body.recipient.trim().slice(0, 128)
        : undefined;
    const slippageTolerance =
      body?.slippageTolerance !== undefined
        ? String(body.slippageTolerance).trim().slice(0, 8)
        : undefined;

    if (
      !Number.isInteger(originChainId) ||
      originChainId <= 0 ||
      !Number.isInteger(destinationChainId) ||
      destinationChainId <= 0
    ) {
      sendJson(res, 400, { message: "Invalid origin or destination chain ID." });
      return;
    }
    if (
      !originCurrency ||
      !destinationCurrency ||
      !/^\d+$/.test(amount) ||
      amount === "0"
    ) {
      sendJson(res, 400, { message: "Invalid currency or quote amount." });
      return;
    }
    if (!user) {
      sendJson(res, 400, { message: "Valid user address is required." });
      return;
    }

    const quotePayload = {
      user,
      originChainId,
      destinationChainId,
      originCurrency,
      destinationCurrency,
      amount,
      tradeType: "EXACT_INPUT",
    };
    if (recipient) quotePayload.recipient = recipient;
    if (slippageTolerance && /^\d+$/.test(slippageTolerance)) {
      quotePayload.slippageTolerance = slippageTolerance;
    }
    // Attribution comes from the x-api-key header; the referrer tags
    // this surface. Relay rejects a referrer without a key, so only
    // send it when the key is configured (it is, in production).
    if (process.env.RELAY_API_KEY?.trim()) {
      quotePayload.referrer = "primeway";
    }

    try {
      const upstream = await fetchWithTimeout(
        `${relayApiBase}/quote/v2`,
        {
          method: "POST",
          headers: relayHeaders(),
          body: JSON.stringify(quotePayload),
        },
        10_000
      );
      const data = await upstream.json().catch(() => ({}));
      sendJson(res, upstream.status, data);
    } catch {
      sendJson(res, 502, { message: "Unable to reach Relay quoting engine." });
    }
  }

  async function handleStatus(req, res, url) {
    const requestId = (url.searchParams.get("requestId") || "").trim();
    if (!/^(0x[0-9a-fA-F]{16,128}|[a-zA-Z0-9_-]{8,128})$/.test(requestId)) {
      sendJson(res, 400, { message: "Invalid Relay requestId." });
      return;
    }
    try {
      const upstreamUrl = new URL(`${relayApiBase}/intents/status/v3`);
      upstreamUrl.searchParams.set("requestId", requestId);
      const upstream = await fetchWithTimeout(
        upstreamUrl.toString(),
        { headers: relayHeaders() },
        7000
      );
      const data = await upstream.json().catch(() => ({}));
      sendJson(res, upstream.status, data);
    } catch {
      sendJson(res, 502, { message: "Unable to fetch Relay execution status." });
    }
  }

  const isEvmAddress = (value) =>
    typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);

  async function handleTokenPrice(req, res, url) {
    const address = url.searchParams.get("address");
    const chainId = Number(url.searchParams.get("chainId"));
    if (!isEvmAddress(address) || !Number.isInteger(chainId) || chainId <= 0) {
      sendJson(res, 400, { error: "address and chainId are required." });
      return;
    }
    try {
      const upstream = await fetchWithTimeout(
        `${relayApiBase}/currencies/token/price/v2?address=${address}&chainId=${chainId}`,
        { headers: relayHeaders() },
        8000
      );
      const data = await upstream.json().catch(() => ({}));
      if (!upstream.ok || typeof data.price !== "string") {
        sendJson(res, upstream.status === 200 ? 502 : upstream.status, {
          error: "Relay price unavailable for this token.",
        });
        return;
      }
      sendJson(res, 200, { price: data.price });
    } catch {
      sendJson(res, 502, { error: "Unable to reach Relay price endpoint." });
    }
  }

  async function handleTokenMarket(req, res, url) {
    const address = url.searchParams.get("address");
    const chainId = Number(url.searchParams.get("chainId"));
    const symbol = (url.searchParams.get("symbol") || "").toUpperCase();
    const cgIdBySymbol = symbol ? COINGECKO_IDS[symbol] : undefined;
    const cacheKey = `market:${String(address).toLowerCase()}:${chainId}:${symbol}`;
    const cached = cachedTokenData(cacheKey);
    if (cached) {
      sendJson(res, 200, cached);
      return;
    }

    const usd = (value) =>
      value && typeof value === "object" ? value.usd : undefined;

    try {
      const slug = COINGECKO_CHAIN_SLUGS[chainId];
      if (slug && isEvmAddress(address)) {
        const upstream = await fetchWithTimeout(
          `${COINGECKO_API_BASE}/coins/${slug}/contract/${address}`,
          { headers: { accept: "application/json" } },
          8000
        );
        if (upstream.ok) {
          const payload = await upstream.json();
          const marketData = payload.market_data ?? {};
          const rawDescription = (payload.description?.en ?? "")
            .replace(/<[^>]*>/g, " ")
            .replace(/\s+/g, " ")
            .trim();
          const description =
            rawDescription.length > 600
              ? rawDescription.slice(0, 600).replace(/\s+\S*$/, "")
              : rawDescription;
          const result = {
            id: payload.id,
            symbol: (payload.symbol ?? symbol).toUpperCase(),
            name: payload.name,
            description: description || undefined,
            priceUsd: usd(marketData.current_price),
            marketCapUsd: usd(marketData.market_cap),
            volume24hUsd: usd(marketData.total_volume),
            change1hPct: usd(marketData.price_change_percentage_1h_in_currency),
            change24hPct: marketData.price_change_percentage_24h,
            change7dPct: usd(marketData.price_change_percentage_7d_in_currency),
          };
          cacheTokenData(cacheKey, result, 60_000);
          sendJson(res, 200, result);
          return;
        }
      }

      if (cgIdBySymbol) {
        const upstream = await fetchWithTimeout(
          `${COINGECKO_API_BASE}/coins/markets?vs_currency=usd&ids=${cgIdBySymbol}&price_change_percentage=1h,24h,7d`,
          { headers: { accept: "application/json" } },
          8000
        );
        if (upstream.ok) {
          const rows = await upstream.json();
          const row = Array.isArray(rows) ? rows[0] : undefined;
          if (row) {
            const result = {
              id: row.id,
              symbol: (row.symbol ?? symbol).toUpperCase(),
              name: row.name,
              priceUsd: row.current_price,
              marketCapUsd: row.market_cap,
              volume24hUsd: row.total_volume,
              change1hPct: row.price_change_percentage_1h_in_currency,
              change24hPct: row.price_change_percentage_24h,
              change7dPct: row.price_change_percentage_7d_in_currency,
            };
            cacheTokenData(cacheKey, result, 60_000);
            sendJson(res, 200, result);
            return;
          }
        }
      }

      sendJson(res, 404, { error: "No market data available for this token." });
    } catch {
      sendJson(res, 502, { error: "Unable to reach market data provider." });
    }
  }

  async function handleTokenChart(req, res, url) {
    const id = url.searchParams.get("id");
    const rawDays = Number(url.searchParams.get("days"));
    const days = [1, 7, 30, 365].includes(rawDays) ? rawDays : 1;
    if (!id || !/^[a-z0-9][a-z0-9-_]*$/i.test(id)) {
      sendJson(res, 400, { error: "A valid coin id is required." });
      return;
    }
    const cacheKey = `chart:${id}:${days}`;
    const cached = cachedTokenData(cacheKey);
    if (cached) {
      sendJson(res, 200, cached);
      return;
    }
    try {
      const upstream = await fetchWithTimeout(
        `${COINGECKO_API_BASE}/coins/${id}/market_chart?vs_currency=usd&days=${days}`,
        { headers: { accept: "application/json" } },
        10_000
      );
      if (!upstream.ok) {
        sendJson(res, upstream.status, { error: "Chart data unavailable for this token." });
        return;
      }
      const data = await upstream.json();
      const result = { prices: Array.isArray(data.prices) ? data.prices : [] };
      cacheTokenData(cacheKey, result, 300_000);
      sendJson(res, 200, result);
    } catch {
      sendJson(res, 502, { error: "Unable to reach chart data provider." });
    }
  }

  // Returns true when the request was an /api/... route and has been
  // answered (or is being answered); false lets server.js fall through
  // to its existing routes and static hosting.
  function handle(req, res) {
    const url = new URL(req.url, "http://localhost");
    const route = `${req.method} ${url.pathname}`;
    const routes = {
      "GET /api/health": () =>
        sendJson(res, 200, { status: "ok", ok: true, timestamp: Date.now() }),
      "GET /api/prices": () => handlePrices(req, res),
      "GET /api/relay/chains": () => handleChains(req, res),
      "POST /api/relay/currencies": () => handleCurrencies(req, res),
      "POST /api/relay/quote": () => handleQuote(req, res),
      "GET /api/relay/status": () => handleStatus(req, res, url),
      "GET /api/token/price": () => handleTokenPrice(req, res, url),
      "GET /api/token/market": () => handleTokenMarket(req, res, url),
      "GET /api/token/chart": () => handleTokenChart(req, res, url),
    };
    const handler = routes[route];
    if (!handler) {
      if (url.pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: "not found" });
        return true;
      }
      return false;
    }
    Promise.resolve(handler()).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
    });
    return true;
  }

  return { handle };
}

module.exports = { createPrimewayLiveApi, mapChainToNetwork, mapCurrencyToToken };
