// SPDX-License-Identifier: MIT
// armUserlandLine uses the runner's line buffer, so partial serial chunks
// cannot satisfy a waiter. The shell reports success only after checking the
// exact captured program output and its exit status.
export async function runLinkedPair(vm, armUserlandLine, compileCallCounts, compileCallDelta) {
  const results = [];
  for (const variant of ['A', 'B']) {
    const marker = 'LINKED_PC_' + variant + '_EXIT_0';
    const failure = 'LINKED_PC_' + variant + '_FAIL';
    const expected = 'LINKED_PC_' + variant + '_OK';
    // printf's format string keeps the completion marker out of the echoed
    // command. Capture stdout before checking the program's actual status.
    const capture = '__linked_out=$(/fixed-linked-reloc ' + variant + '); __linked_rc=$?; ' +
      'if [ "$__linked_rc" -eq 0 ] && [ "$__linked_out" = ' + "'" + expected + "'" + ' ]; then ' +
      "printf 'LINKED_%s_" + variant + "_EXIT_%s\\n' PC \"$__linked_rc\"; else " +
      "printf 'LINKED_%s_" + variant + "_FAIL status=%s\\n' PC \"$__linked_rc\"; fi\n";
    if (capture.includes(marker) || capture.includes(failure))
      throw new Error('linked completion marker occurs in command echo');
    const before = compileCallCounts();
    const waiter = armUserlandLine(marker, failure);
    try { vm.write(capture); }
    catch (error) { waiter.cancel(); throw error; }
    const completion = await waiter.promise;
    if (completion.line !== marker) throw new Error('unexpected linked completion');
    results.push({variant, correct:true, exitStatus:0,
      compileCalls:compileCallDelta(before, compileCallCounts())});
  }
  return results;
}
