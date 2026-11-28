import { useState } from 'react';
import { Modal, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';

import { type CalDavCredentials } from './caldav';

export function RadicaleSettings({ saved, onClose, onConnect }: {
  saved?: CalDavCredentials;
  onClose: () => void;
  onConnect: (credentials: CalDavCredentials, includeInk: boolean) => void;
}) {
  const [url, setUrl] = useState(saved?.url ?? '');
  const [username, setUsername] = useState(saved?.username ?? '');
  const [password, setPassword] = useState(saved?.password ?? '');
  const [includeInk, setIncludeInk] = useState(false);
  const ready = Boolean(url.trim() && username.trim() && password);

  return (
    <Modal transparent visible onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.dialog}>
          <Text accessibilityRole="header" style={styles.title}>Radicale calendar</Text>
          <Text style={styles.text}>Use the Edit URL for the calendar connected to Kontact.</Text>
          <TextInput accessibilityLabel="Calendar Edit URL" placeholder="https://server/user/calendar/"
            placeholderTextColor="#555" value={url} autoCapitalize="none" autoCorrect={false} keyboardType="url"
            onChangeText={setUrl} style={styles.input} />
          <TextInput accessibilityLabel="Radicale username" placeholder="Username" placeholderTextColor="#555"
            value={username} autoCapitalize="none" autoCorrect={false} onChangeText={setUsername} style={styles.input} />
          <TextInput accessibilityLabel="Radicale password" placeholder="Password" placeholderTextColor="#555"
            value={password} secureTextEntry autoCapitalize="none" onChangeText={setPassword} style={styles.input} />
          <View style={styles.row}>
            <Text style={styles.text}>Include ink from the open calendar</Text>
            <Switch accessibilityLabel="Include ink from the open calendar" value={includeInk} onValueChange={setIncludeInk} />
          </View>
          <View style={styles.actions}>
            <Pressable accessibilityRole="button" onPress={onClose} style={styles.button}>
              <Text style={styles.text}>Cancel</Text>
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityState={{ disabled: !ready }} disabled={!ready}
              style={[styles.button, !ready && styles.disabled]}
              onPress={() => onConnect({ url, username, password }, includeInk)}>
              <Text style={styles.text}>Connect and sync</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#0006', padding: 12 },
  dialog: { width: '100%', maxWidth: 520, backgroundColor: '#fff', borderWidth: 2, borderColor: '#292929', padding: 14, gap: 8 },
  title: { fontSize: 21, fontWeight: '700', color: '#151515' },
  text: { fontSize: 15, color: '#151515' },
  input: { borderWidth: 1, borderColor: '#444', color: '#151515', minHeight: 40, paddingHorizontal: 10 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8 },
  button: { minHeight: 44, justifyContent: 'center', borderWidth: 1, borderColor: '#444', paddingHorizontal: 12 },
  disabled: { opacity: 0.4 },
});
