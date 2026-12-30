<?php
// SPDX-License-Identifier: MIT
declare(strict_types=1);

$n = 250000;
echo "C3_PHASE|php84|begin\n";
$sum = 0;
$buckets = [];
for ($i = 0; $i < $n; ++$i) {
    if (($i & 1) === 0) {
        $sum += 3 * $i;
    } else {
        $sum += 5 * $i;
    }
    $key = 'k' . ($i % 257);
    $buckets[$key] = ($buckets[$key] ?? 0) + ($i % 19);
}
if ($sum !== 124999625000 || array_sum($buckets) !== 2249983) {
    fwrite(STDERR, "PHP_LOOP_FAIL sum={$sum} buckets=" . array_sum($buckets) . "\n");
    exit(1);
}

$payload = ['sum' => $sum, 'rows' => array_values($buckets)];
$json = json_encode($payload, JSON_THROW_ON_ERROR);
$decoded = json_decode($json, true, 512, JSON_THROW_ON_ERROR);
if ($decoded !== $payload) {
    fwrite(STDERR, "PHP_JSON_FAIL\n");
    exit(2);
}

$sha = hash('sha256', 'abc');
if ($sha !== 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad') {
    fwrite(STDERR, "PHP_SHA_FAIL\n");
    exit(3);
}
$text = str_repeat("wasys-region-probe|", 4096);
$compressed = gzdeflate($text, 6);
if (!is_string($compressed) || gzinflate($compressed) !== $text) {
    fwrite(STDERR, "PHP_ZLIB_FAIL\n");
    exit(4);
}
if (preg_match_all('/(region|probe)/', $text, $matches) !== 8192) {
    fwrite(STDERR, "PHP_PCRE_FAIL\n");
    exit(5);
}

$pipes = [];
$process = proc_open([PHP_BINARY, '-r', 'echo "7";'], [
    0 => ['pipe', 'r'],
    1 => ['pipe', 'w'],
    2 => ['pipe', 'w'],
], $pipes);
if (!is_resource($process)) {
    fwrite(STDERR, "PHP_PROC_OPEN_FAIL\n");
    exit(6);
}
fclose($pipes[0]);
$child = stream_get_contents($pipes[1]);
fclose($pipes[1]);
$child_error = stream_get_contents($pipes[2]);
fclose($pipes[2]);
$child_status = proc_close($process);
if ($child_status !== 0 || $child !== '7' || $child_error !== '') {
    fwrite(STDERR, "PHP_CHILD_FAIL status={$child_status} stdout={$child} stderr={$child_error}\n");
    exit(7);
}

printf(
    "PHP_OK version=%s loops=%d sum=%d buckets=%d sha256=verified json=roundtrip zlib=roundtrip pcre=verified proc=child-ok/%s\n",
    PHP_VERSION,
    $n,
    $sum,
    array_sum($buckets),
    $child
);
echo "C3_PHASE|php84|complete\n";
