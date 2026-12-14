import type { NormalizedBranch } from "../src/liquidation/config/types.js";
import type { BranchPolicy } from "../src/liquidation/ports/lucent-reader.js";

export const branch: NormalizedBranch = {
  id: "xlm",
  name: "Lucent XLM",
  collateralSymbol: "XLM",
  collateralSac: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  collateralDecimals: 7,
  debtDecimals: 7,
  contracts: {
    branchManager: "CAQ2GNE7Z42AB5WFJUU65UNZWYMZDFNV4GGCIRXNLZKEALD3TRJCWOFO",
    troveManager: "CDKXVYC3MCQ67HIB3E7R52JHFIAQ3EGLXTETCNPJ2HTGGQMQ52WZQSIU",
    sortedTroves: "CABRBGJCCMON4CWC4TFR3AVOU4IH57OUUZY553HCMPUYYIWZZXN73TD6",
    priceFeed: "CA4O3ENGB4F3G3CDZQBG5NIAQ6YU62BM7BDUK6CGIY632SV7DORJDCI5",
    activePool: "CDFAR5DXQFXRPBNDTGK2SC6DOPXKSBXSI2JQBHDZSB2SYPS5HHWS57CU",
    defaultPool: "CCR3G5LJRJXRQ7XGYTQHQDERYASCM644PT6PAAFQOHLWCMR6TCZI3RYD",
    collateralSurplusPool: "CCPFELFPQS2VUH3NAN26YY6ESLZNZNXJ3AYULIQ4SROPHWGFXOE5PBXL",
    stabilityPool: "CCLMEP4Z5CSFYQDG3M5JCUB34DKHC27L3M2547QIHBKL5ZQ6ICL5M2H2",
    borrowerOperations: "CB43HKXSCYMG7WOLAPWTMK3RUEQ5L6U74TZJSPY53ZHW62H63XWBXY26",
    collateralRegistry: "CBKGNHHPFUZJDJOHRKABJISBU27GYRJNXJFFIKNFON7DUOCSPJUHE57R",
    starUsdController: "CBITD3AXOMZPGSPD7OPBRDI72MMTQ6HDT2I27PCMH2GXESIZCIUNOZZD",
    troveNft: "CBMWXACLQOVX35AKBFI3KKL5XWR37ZQJDXHQVZEASE3PDZVS7IFGL7NG",
  },
  artifactHashes: {},
  sourceCommit: "5af12d1a45b538f63cda9df142c8234e327876f1",
  initialEventLedger: null,
  maxLiquidationBatch: 6,
};

export const policy: BranchPolicy = {
  ledger: 123n,
  effectivePrice: 100_000_000_000_000n,
  priceFeedUpdatedAt: 1_700_000_000n,
  shutdown: false,
  risk: { minimumCollateralRatio: 110_000_000_000_000n },
  activeCount: 1n,
  lastZombieTrove: null,
  versions: {
    branchManager: 14,
    troveManager: 6,
    sortedTroves: 3,
    priceFeed: 4,
  },
};
