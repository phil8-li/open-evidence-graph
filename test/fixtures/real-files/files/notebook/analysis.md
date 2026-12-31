# River Discharge Analysis

Reads `../river/readings.csv` and plots station discharge.


```python
%matplotlib inline
import csv
import matplotlib.pyplot as plt

with open('../river/readings.csv', newline='', encoding='utf-8') as f:
    rows = list(csv.DictReader(f))

stations = [r['station'] for r in rows]
flows = [float(r['flow_cms']) for r in rows]
print(f'Stations: {len(rows)}, Total flow: {sum(flows):.1f} cms')

fig, ax = plt.subplots(figsize=(4.2, 2.4), dpi=72)
ax.barh(stations, flows, color='#2563eb')
ax.set_xlabel('Flow (cms)')
ax.set_title('River Gauge Discharge')
fig.tight_layout()
plt.show()

```

    Stations: 4, Total flow: 41.5 cms



    
![png](analysis_files/analysis_1_1.png)
    

