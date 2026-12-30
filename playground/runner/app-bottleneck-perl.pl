# SPDX-License-Identifier: MIT
use strict;
use warnings;
use JSON::PP;

sub emit_maps {
    open my $maps, '<', '/proc/self/maps' or die "PERL_MAPS_FAIL $!";
    my @raw = <$maps>;
    chomp @raw;
    close $maps;
    print 'C3_MAP|' . JSON::PP->new->encode({ process => 'perl5', pid => $$, raw => \@raw }) . "\n";
}

emit_maps();
print "C3_PHASE|perl5|startup_complete\n";
print "C3_PHASE|perl5|loop_begin\n";
my $n = 50_000;
my $sum = 0;
my %buckets;
for (my $i = 0; $i < $n; ++$i) {
    $sum += ($i % 2 == 0) ? 3 * $i : 5 * $i;
    $buckets{'k' . ($i % 257)} += $i % 19;
}
my $bucket_total = 0;
$bucket_total += $_ for values %buckets;
die "PERL_LOOP_FAIL sum=$sum buckets=$bucket_total\n" unless $sum == 4_999_925_000 && $bucket_total == 449_956;
print "C3_PHASE|perl5|loop_complete\n";
print "C3_PHASE|perl5|regex_begin\n";
my $text = 'wasys region probe ' x 256;
my $matches = () = $text =~ /(region|probe)/g;
die "PERL_REGEX_FAIL matches=$matches\n" unless $matches == 512;
print "C3_PHASE|perl5|regex_complete\n";
print "PERL_OK version=$^V loops=$n sum=$sum buckets=$bucket_total matches=$matches regex=verified\n";
