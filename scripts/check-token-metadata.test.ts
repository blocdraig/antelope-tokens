import { ABI, API, APIError, Blob, Serializer, type ChainAPI } from "@wharfkit/antelope";
import { expect, test, vi } from "vitest";
import { currencyChecker } from "./currency-health.js";
import { checkWebsite, probeWebsite } from "./website-health.js";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:http", () => ({ request }));

const token = { contract: "test.token", symbol: "TEST", name: "Test" };

test("verifies the exact symbol and distinguishes missing standard stats from unavailable RPC data", async () => {
  const getStats = vi.fn<ChainAPI["get_currency_stats"]>()
    .mockResolvedValueOnce({
      TEST: API.v1.GetCurrencyStatsItemResponse.from({
        supply: "1.0000 TEST", max_supply: "2.0000 TEST", issuer: token.contract,
      }),
    })
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(new Error("HTTP 429"));
  const getAbi = vi.fn<ChainAPI["get_abi"]>()
    .mockResolvedValueOnce({
      account_name: token.contract,
      abi: {
        version: "eosio::abi/1.2",
        tables: [{ name: "stat", type: "currency_stats", index_type: "i64", key_names: [], key_types: [] }],
        structs: [{
          name: "currency_stats", base: "",
          fields: [{ name: "supply", type: "asset" }, { name: "max_supply", type: "asset" }, { name: "issuer", type: "name" }],
        }],
        types: [], variants: [], actions: [], ricardian_clauses: [], action_results: [],
      },
    })
    .mockResolvedValueOnce({ account_name: "custom.token" });
  const check = currencyChecker({ get_abi: getAbi, get_currency_stats: getStats, get_raw_abi: vi.fn() });

  await expect(check(token)).resolves.toBeNull();
  expect(getStats).toHaveBeenCalledWith(token.contract, token.symbol);
  await expect(check(token)).resolves.toMatchObject({ status: "issue" });
  await expect(check({ ...token, contract: "custom.token" })).resolves.toMatchObject({ status: "inconclusive" });
  await expect(check(token)).resolves.toMatchObject({ status: "inconclusive", detail: expect.stringContaining("429") });
  expect(getAbi).toHaveBeenCalledTimes(2);
});

function currencyStatsError(name: string, what: string, message: string) {
  return new APIError("/v1/chain/get_currency_stats", {
    status: 500,
    headers: {},
    text: "",
    json: { error: { name, what, details: [{ message, file: "http_plugin.cpp" }] } },
  });
}

test.each([
  {
    name: "account_query_exception",
    what: "Account Query Exception",
    message: "Fail to retrieve account for test.token",
    finding: { status: "issue", detail: "Contract account not found on-chain." },
  },
  {
    name: "unspecified",
    what: "unspecified",
    message: "unknown key (test.token)",
    finding: { status: "issue", detail: "Contract account not found on-chain." },
  },
  {
    name: "asset_type_exception",
    what: "Invalid asset",
    message: "magnitude of asset amount must be less than 2^62",
    finding: { status: "inconclusive", detail: "Invalid asset in currency stats (magnitude of asset amount must be less than 2^62)." },
  },
  {
    name: "asset_type_exception",
    what: "Invalid asset",
    message: "invalid symbol",
    finding: { status: "issue", detail: "Invalid asset in currency stats (invalid symbol)." },
  },
  {
    name: "contract_table_query_exception",
    what: "Contract Table Query Exception",
    message: "Unable to read table",
    finding: { status: "inconclusive", detail: "RPC could not verify currency stats: Contract Table Query Exception at /v1/chain/get_currency_stats" },
  },
])("classifies $message", async ({ name, what, message, finding }) => {
  const getRawAbi = vi.fn();
  const check = currencyChecker({
    get_abi: vi.fn(),
    get_currency_stats: vi.fn().mockRejectedValue(currencyStatsError(name, what, message)),
    get_raw_abi: getRawAbi,
  });

  await expect(check(token)).resolves.toEqual(finding);
  expect(getRawAbi).not.toHaveBeenCalled();
});

test("checks deployed code and transfer actions after a missing stat table", async () => {
  const zeroHash = "0".repeat(64);
  const transferAbi = ABI.from({ actions: [{ name: "transfer", type: "transfer", ricardian_contract: "" }] });
  const createAbi = ABI.from({ actions: [{ name: "create", type: "create", ricardian_contract: "" }] });
  const getRawAbi = vi.fn<ChainAPI["get_raw_abi"]>()
    .mockRejectedValueOnce(new Error("HTTP 429"))
    .mockResolvedValueOnce(API.v1.GetRawAbiResponse.from({
      account_name: token.contract, code_hash: zeroHash, abi_hash: zeroHash, abi: "",
    }))
    .mockResolvedValueOnce(API.v1.GetRawAbiResponse.from({
      account_name: "custom.token", code_hash: "a".repeat(64), abi_hash: zeroHash,
      abi: new Blob(Serializer.encode({ object: transferAbi }).array),
    }))
    .mockResolvedValueOnce(API.v1.GetRawAbiResponse.from({
      account_name: "other.token", code_hash: "a".repeat(64), abi_hash: zeroHash,
      abi: new Blob(Serializer.encode({ object: createAbi }).array),
    }));
  const check = currencyChecker({
    get_abi: vi.fn(),
    get_currency_stats: vi.fn().mockRejectedValue(currencyStatsError(
      "contract_table_query_exception", "Contract Table Query Exception", "Table stat is not specified in the ABI",
    )),
    get_raw_abi: getRawAbi,
  });

  await expect(check(token)).resolves.toMatchObject({
    status: "inconclusive", detail: expect.stringContaining("Could not verify deployed code or the transfer action (HTTP 429)"),
  });
  const noCode = { status: "issue", detail: "No contract code is deployed to the account." };
  await expect(Promise.all([check(token), check({ ...token, symbol: "ALT" })])).resolves.toEqual([noCode, noCode]);
  await expect(check({ ...token, contract: "custom.token" })).resolves.toEqual({
    status: "inconclusive", detail: "The contract ABI does not define a stat table.",
  });
  await expect(check({ ...token, contract: "other.token" })).resolves.toEqual({
    status: "issue", detail: "The contract ABI does not define a stat table or a transfer action.",
  });
  expect(getRawAbi.mock.calls).toEqual([[token.contract], [token.contract], ["custom.token"], ["other.token"]]);
});

function mockResponse(statusCode: number, location?: string) {
  request.mockImplementationOnce((_url, options, callback) => {
    const lookup = vi.fn();
    options.lookup("ignored", {}, lookup);
    expect(lookup).toHaveBeenCalledWith(null, "1.1.1.1", 4);
    return {
      once: vi.fn(),
      end: () => callback({ statusCode, headers: { location }, destroy: vi.fn() }),
    };
  });
}

test("rechecks each redirect destination and refuses private addresses", async () => {
  request.mockClear();
  mockResponse(302, "http://127.0.0.1/private");
  await expect(probeWebsite("http://1.1.1.1")).resolves.toMatchObject({
    status: "issue",
    detail: "Non-public destination 127.0.0.1.",
  });
  await expect(probeWebsite("http://[::ffff:127.0.0.1]")).resolves.toMatchObject({ status: "issue" });
  expect(request).toHaveBeenCalledTimes(1);
});

test("retries a broken website and clears the finding if it recovers", async () => {
  mockResponse(404);
  mockResponse(200);
  await expect(checkWebsite("http://1.1.1.1")).resolves.toBeNull();
});
