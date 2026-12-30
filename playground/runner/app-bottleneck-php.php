<?php
// SPDX-License-Identifier: MIT
declare(strict_types=1);

function emitMaps(string $process): void
{
    $raw = @file('/proc/self/maps', FILE_IGNORE_NEW_LINES);
    if (!is_array($raw)) {
        fwrite(STDERR, "PHP_MAPS_FAIL process={$process}\n");
        exit(8);
    }
    echo 'C3_MAP|' . json_encode([
        'process' => $process,
        'pid' => getmypid(),
        'raw' => $raw,
    ], JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR) . "\n";
}

$n = 50000;
$pcreJit = (string) ini_get('pcre.jit');
if ($pcreJit !== '0' && $pcreJit !== '1') {
    fwrite(STDERR, "PHP_PCRE_JIT_UNEXPECTED value={$pcreJit}\n");
    exit(9);
}
emitMaps('php84-parent-before');
echo "C3_PHASE|php84|startup_complete\n";

echo "C3_PHASE|php84|branch_hash_begin\n";
$sum = 0;
$buckets = [];
for ($i = 0; $i < $n; ++$i) {
    $sum += ($i & 1) === 0 ? 3 * $i : 5 * $i;
    $key = 'k' . ($i % 257);
    $buckets[$key] = ($buckets[$key] ?? 0) + ($i % 19);
}
if ($sum !== 4999925000 || array_sum($buckets) !== 449956) {
    fwrite(STDERR, "PHP_LOOP_FAIL sum={$sum} buckets=" . array_sum($buckets) . "\n");
    exit(1);
}
echo "C3_PHASE|php84|branch_hash_complete\n";

echo "C3_PHASE|php84|sha256_begin\n";
$sha = hash('sha256', 'abc');
if ($sha !== 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad') {
    fwrite(STDERR, "PHP_SHA_FAIL\n");
    exit(3);
}
echo "C3_PHASE|php84|sha256_complete\n";

echo "C3_PHASE|php84|json_begin\n";
$payload = ['sum' => $sum, 'rows' => array_values($buckets)];
$json = json_encode($payload, JSON_THROW_ON_ERROR);
$decoded = json_decode($json, true, 512, JSON_THROW_ON_ERROR);
if ($decoded !== $payload) {
    fwrite(STDERR, "PHP_JSON_FAIL\n");
    exit(2);
}
echo "C3_PHASE|php84|json_complete\n";

echo "C3_PHASE|php84|zlib_begin\n";
$text = str_repeat("wasys-region-probe|", 4096);
$compressed = gzdeflate($text, 6);
if (!is_string($compressed) || gzinflate($compressed) !== $text) {
    fwrite(STDERR, "PHP_ZLIB_FAIL\n");
    exit(4);
}
echo "C3_PHASE|php84|zlib_complete\n";

echo "C3_PHASE|php84|pcre_begin\n";
echo "C3_PCRE_JIT|" . ini_get('pcre.jit') . "\n";
if (preg_match_all('/(region|probe)/', $text, $matches) !== 8192) {
    fwrite(STDERR, "PHP_PCRE_FAIL\n");
    exit(5);
}
echo "C3_PHASE|php84|pcre_complete\n";
emitMaps('php84-parent-after-pcre');

echo "C3_PHASE|php84|proc_open_begin\n";
$childCode = '$raw=file("/proc/self/maps", FILE_IGNORE_NEW_LINES); fwrite(STDERR, "C3_MAP|".json_encode(["process"=>"php84-child","pid"=>getmypid(),"raw"=>$raw], JSON_UNESCAPED_SLASHES)."\\n"); echo "7";';
$pipes = [];
$process = proc_open([PHP_BINARY, '-d', 'pcre.jit=' . $pcreJit, '-r', $childCode], [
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
$childError = stream_get_contents($pipes[2]);
fclose($pipes[2]);
$childStatus = proc_close($process);
$childMap = trim($childError);
if ($childStatus !== 0 || $child !== '7' || !str_starts_with($childMap, 'C3_MAP|')) {
    fwrite(STDERR, "PHP_CHILD_FAIL status={$childStatus} stdout={$child} stderr=" . substr($childError, 0, 300) . "\n");
    exit(7);
}
echo $childMap . "\n";
echo "C3_PHASE|php84|proc_open_complete\n";

printf(
    "PHP_OK version=%s pcre_jit=%s loops=%d sum=%d buckets=%d sha256=verified json=roundtrip zlib=roundtrip pcre=verified proc=child-ok/%s\n",
    PHP_VERSION,
    $pcreJit,
    $n,
    $sum,
    array_sum($buckets),
    $child
);
echo "C3_PHASE|php84|complete\n";
