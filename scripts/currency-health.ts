import { ABI, APIError, type ChainAPI } from "@wharfkit/antelope";
import { type Finding } from "./check-token-metadata.js";
import { type Token } from "./token-utils.js";

function currencyError(error: unknown): Finding {
  if (error instanceof APIError) {
    const details = error.details ?? [];
    if (
      error.message.startsWith("Account not found at ") ||
      (error.name === "account_query_exception" &&
        details.some(({ message }) => message.startsWith("Fail to retrieve account for ")))
    ) {
      return { status: "issue", detail: "Contract account not found on-chain." };
    }

    if (error.path === "/v1/chain/get_currency_stats" && error.name === "asset_type_exception") {
      const detail = details[0]?.message ?? "Invalid asset";
      const amountOutOfRange = details.some(({ message }) => message === "magnitude of asset amount must be less than 2^62");
      return {
        status: amountOutOfRange ? "inconclusive" : "issue",
        detail: `Invalid asset in currency stats (${detail}).`,
      };
    }
  }

  return {
    status: "inconclusive",
    detail: `RPC could not verify currency stats: ${error instanceof Error ? error.message : String(error)}`,
  };
}

export function currencyChecker(client: Pick<ChainAPI, "get_abi" | "get_currency_stats" | "get_raw_abi">) {
  const standards = new Map<string, Promise<boolean>>();
  const missingStats = new Map<string, Promise<Finding>>();

  function usesStandardStats(contract: string) {
    let check = standards.get(contract);
    if (!check) {
      check = client.get_abi(contract).then(({ abi }) => {
        const stat = abi?.tables.find((table) => table.name.toString() === "stat");
        const fields = abi?.structs.find((struct) => struct.name === stat?.type)?.fields;
        return ["supply", "max_supply", "issuer"].every((name) =>
          fields?.some((field) => field.name === name),
        );
      }).catch((error) => {
        standards.delete(contract);
        throw error;
      });
      standards.set(contract, check);
    }
    return check;
  }

  function checkMissingStatTable(contract: string) {
    let check = missingStats.get(contract);
    if (!check) {
      check = client.get_raw_abi(contract).then(({ code_hash, abi }): Finding => {
        if (code_hash.equals("0".repeat(64))) {
          return { status: "issue", detail: "No contract code is deployed to the account." };
        }
        const hasTransfer = abi.array.length > 0 &&
          ABI.from(abi).actions.some((action) => action.name.toString() === "transfer");
        if (!hasTransfer) {
          return { status: "issue", detail: "The contract ABI does not define a stat table or a transfer action." };
        }
        return { status: "inconclusive", detail: "The contract ABI does not define a stat table." };
      }).catch((error: unknown): Finding => {
        missingStats.delete(contract);
        return {
          status: "inconclusive",
          detail: `The contract ABI does not define a stat table. Could not verify deployed code or the transfer action (${error instanceof Error ? error.message : String(error)}).`,
        };
      });
      missingStats.set(contract, check);
    }
    return check;
  }

  return async (token: Token): Promise<Finding | null> => {
    try {
      const stats = await client.get_currency_stats(token.contract, token.symbol);
      if (stats[token.symbol]?.supply.symbol.code.toString() === token.symbol) return null;
      if (await usesStandardStats(token.contract)) {
        return { status: "issue", detail: "Symbol missing from the contract's standard currency stats." };
      }
      return { status: "inconclusive", detail: "No matching currency stats or standard stat table found." };
    } catch (error) {
      if (error instanceof APIError && error.path === "/v1/chain/get_currency_stats" &&
        error.name === "contract_table_query_exception" &&
        error.details?.some(({ message }) => message === "Table stat is not specified in the ABI")) {
        return checkMissingStatTable(token.contract);
      }
      return currencyError(error);
    }
  };
}
