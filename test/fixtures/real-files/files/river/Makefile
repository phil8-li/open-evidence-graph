.PHONY: all clean

all: totals.csv

totals.csv: \
	readings.csv
	awk -F, 'NR==1 {print "metric,value"; next} {sum+=$$3; n++} END {printf "station_count,%d\ntotal_flow_cms,%.1f\nmean_flow_cms,%.2f\n", n, sum, sum/n}' readings.csv > totals.csv

clean:
	rm -f totals.csv
