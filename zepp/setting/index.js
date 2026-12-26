AppSettingsPage({
  build({ settingsStorage }) {
    return Section({ title: '从 Reader Next 传书' }, [
      Text({}, '在同一部手机的 Reader Next 选择一本 TXT，复制传书地址。'),
      TextInput({
        label: settingsStorage.getItem('readerNextLink') ? '替换传书地址' : '粘贴传书地址',
        onChange: value => settingsStorage.setItem('readerNextLink', String(value).trim())
      }),
      Text({}, settingsStorage.getItem('readerNextLink') ? '已填地址。回到 Reader Next 的传书页，再在手表书库点「接收」。' : '请先填写传书地址。')
    ])
  }
})
