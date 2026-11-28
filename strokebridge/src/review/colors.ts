const colors = ['#147d92', '#bc542d', '#7651b6', '#32804a', '#bc3f78', '#846016', '#325bba', '#747b26']
export const groupColor = (i: number) => colors[i] ?? `hsl(${(i * 137.508) % 360} 65% 40%)`
