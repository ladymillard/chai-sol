import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { assert } from "chai";

describe("escrow oracle verification", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.Escrow as Program<any>;
  const poster = provider.wallet as anchor.Wallet;
  const oracle = Keypair.generate();
  const firstWorker = Keypair.generate();
  const secondWorker = Keypair.generate();

  const TASK_ID = "oracle-retry";
  const bounty = new anchor.BN(0.2 * LAMPORTS_PER_SOL);

  const [oracleConfigPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("oracle_config")],
    program.programId
  );
  const [taskEscrowPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("task"), poster.publicKey.toBuffer(), Buffer.from(TASK_ID)],
    program.programId
  );
  const [taskResultPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("result"), taskEscrowPda.toBuffer()],
    program.programId
  );

  const fund = async (to: PublicKey, sol: number) => {
    await provider.sendAndConfirm(
      new anchor.web3.Transaction().add(
        SystemProgram.transfer({
          fromPubkey: poster.publicKey,
          toPubkey: to,
          lamports: sol * LAMPORTS_PER_SOL,
        })
      )
    );
  };

  const submit = (worker: Keypair, url: string) =>
    program.methods
      .submitResult(url, Array(32).fill(1))
      .accounts({
        worker: worker.publicKey,
        taskEscrow: taskEscrowPda,
        taskResult: taskResultPda,
        systemProgram: SystemProgram.programId,
      })
      .signers([worker])
      .rpc();

  const verify = (worker: Keypair, passed: boolean) =>
    program.methods
      .verifyResult(passed)
      .accounts({
        oracle: oracle.publicKey,
        oracleConfig: oracleConfigPda,
        taskEscrow: taskEscrowPda,
        taskResult: taskResultPda,
        worker: worker.publicKey,
      })
      .signers([oracle])
      .rpc();

  before(async () => {
    await fund(firstWorker.publicKey, 0.05);
    await fund(secondWorker.publicKey, 0.05);

    await program.methods
      .initializeOracle(oracle.publicKey)
      .accounts({
        oracleConfig: oracleConfigPda,
        admin: poster.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    await program.methods
      .initializeTask(TASK_ID, bounty, "Task the oracle checks")
      .accounts({
        poster: poster.publicKey,
        taskEscrow: taskEscrowPda,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
  });

  it("re-opens the task for another worker after a failed verification", async () => {
    await submit(firstWorker, "https://example.com/first");
    const firstBalance = await provider.connection.getBalance(firstWorker.publicKey);

    await verify(firstWorker, false);

    const task = await program.account.taskEscrow.fetch(taskEscrowPda);
    assert.ok(task.status.open, "task should be open again");
    assert.isNull(task.assignedAgent, "failed worker should no longer be assigned");
    // The failed result is closed and its rent goes back to the worker who paid it.
    assert.isNull(await provider.connection.getAccountInfo(taskResultPda));
    assert.isAbove(
      await provider.connection.getBalance(firstWorker.publicKey),
      firstBalance
    );

    await submit(secondWorker, "https://example.com/second");
    const before = await provider.connection.getBalance(secondWorker.publicKey);
    await verify(secondWorker, true);
    const after = await provider.connection.getBalance(secondWorker.publicKey);

    assert.equal(after - before, bounty.toNumber());
    const done = await program.account.taskEscrow.fetch(taskEscrowPda);
    assert.ok(done.status.completed);
    assert.equal(done.completedAgent.toBase58(), secondWorker.publicKey.toBase58());
  });
});
